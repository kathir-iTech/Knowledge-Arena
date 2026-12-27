/**
 * Two-layer semantic deduplication for AI PDF Forge v2:
 *
 * Layer 1 (sync, zero API cost):
 *   - Normalized character 4-gram Jaccard similarity (`>= 0.85` duplicate)
 *   - Code/Math Entity Signature diff guard (prevents collapsing questions whose
 *     numeric constants, operators, code identifiers, or math expressions differ).
 *
 * Layer 2 (optional, `gemini-embedding-001` 768-dim L2-normalized):
 *   - `Float32Array` dot product `>= 0.90`, gated by the same entity diff guard.
 *   - Only queries embeddings for items sharing an entity signature with another item,
 *     and falls back cleanly to Layer 1 on error or missing API key.
 */

import {
  cosineSimilarityNormalized,
  DEFAULT_EMBEDDING_DIMENSIONS,
  embedTextsBatch,
} from '@/ai/embeddings';

export const CHAR_NGRAM_SIZE = 4;
export const CHAR_NGRAM_DUP_THRESHOLD = 0.85;
export const EMBEDDING_DUP_THRESHOLD = 0.90;

export interface DedupeableQuestion {
  text: string;
  codeSnippet?: string;
}

export interface EntitySignature {
  numbers: string[];
  operators: string[];
  codeIdentifiers: string[];
  mathExpressions: string[];
}

export interface SemanticDedupeOptions {
  enableEmbeddings?: boolean;
  ngramThreshold?: number;
  embeddingThreshold?: number;
  embedFn?: (texts: string[]) => Promise<Array<Float32Array | null> | null>;
}

const CODE_KEYWORDS = new Set([
  'let', 'var', 'const', 'function', 'return', 'if', 'else', 'for', 'while',
  'do', 'switch', 'case', 'break', 'continue', 'def', 'class', 'import', 'from',
  'export', 'new', 'this', 'self', 'true', 'false', 'null', 'none', 'undefined',
  'void', 'int', 'float', 'double', 'char', 'string', 'bool', 'boolean', 'public',
  'private', 'protected', 'static', 'final', 'async', 'await', 'try', 'catch',
  'finally', 'throw', 'print', 'println', 'in', 'is', 'not', 'and', 'or',
]);

const CODE_OPERATOR_RE = /===|!==|==|!=|<=|>=|&&|\|\||<<|>>|\+\+|--|\+=|-=|\*=|\/=|->|=>|\*\*|[+\-*/%<>^&=|!~]|∫|∑|√|±|×|÷|≤|≥|≠/g;
const PROSE_OPERATOR_RE = /(?:===|!==|==|!=|<=|>=|&&|\|\||<<|>>|\+\+|--|\+=|-=|\*=|\/=|->|=>|\*\*|∫|∑|√|±|×|÷|≤|≥|≠|(?<=[\d)\sA-Za-z])[+*/%^=<>](?=[\d(\sA-Za-z])|(?<=\s|\d)-(?=\s|\d))/g;
const NUMBER_RE = /\b(?:0x[0-9a-fA-F]+|0b[01]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?%?)\b/gi;
const MATH_SPAN_RE = /\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$(?!\d+(?:\.\d+)?(?:\s+(?:to|and|or)\b|[\s,.;:!?)]|$))[^$\n]+\$/gi;
const LATEX_CMD_RE = /\\[a-zA-Z]+/g;
const IDENTIFIER_RE = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;

function normalizeTextForNgrams(s: string): string {
  return s
    .toLowerCase()
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```/g, ' '))
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeNumberToken(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.startsWith('0x') || lower.startsWith('0b')) return lower;
  const pct = lower.endsWith('%') ? '%' : '';
  const core = pct ? lower.slice(0, -1) : lower;
  if (/^\d+(?:\.\d+)?$/.test(core)) {
    const n = Number(core);
    if (Number.isFinite(n)) return `${n}${pct}`;
  }
  return lower;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function extractCodeBlocksAndInline(text: string): { codeParts: string[]; proseOnly: string } {
  const codeParts: string[] = [];
  let prose = text.replace(/```(?:[a-zA-Z0-9_-]*)\s*([\s\S]*?)```/g, (_m, body: string) => {
    if (body) codeParts.push(body);
    return ' ';
  });
  prose = prose.replace(/`([^`]+)`/g, (_m, body: string) => {
    if (body) codeParts.push(body);
    return ' ';
  });
  return { codeParts, proseOnly: prose };
}

/**
 * Extracts a structured signature of numbers, operators, code identifiers,
 * and math expressions so structurally distinct STEM variants are never merged.
 */
export function extractEntitySignature(text: string, codeSnippet?: string): EntitySignature {
  const { codeParts, proseOnly } = extractCodeBlocksAndInline(text || '');
  if (codeSnippet && codeSnippet.trim().length > 0) {
    codeParts.push(codeSnippet);
  }
  const combinedCode = codeParts.join('\n');

  // Math expressions from prose & code
  const mathExprs: string[] = [];
  const mathMatches = proseOnly.match(MATH_SPAN_RE) ?? [];
  for (const m of mathMatches) {
    const normalized = m.replace(/\s+/g, '').toLowerCase();
    if (normalized) mathExprs.push(normalized);
  }
  const latexCmds = proseOnly.match(LATEX_CMD_RE) ?? [];
  for (const cmd of latexCmds) {
    mathExprs.push(cmd.toLowerCase());
  }

  // Numbers across prose + code
  const numbers: string[] = [];
  for (const m of (proseOnly + ' ' + combinedCode).match(NUMBER_RE) ?? []) {
    numbers.push(normalizeNumberToken(m));
  }

  // Operators (strict in prose, full set inside code/math)
  const operators: string[] = [];
  for (const op of combinedCode.match(CODE_OPERATOR_RE) ?? []) {
    operators.push(op);
  }
  for (const expr of mathMatches) {
    for (const op of expr.match(CODE_OPERATOR_RE) ?? []) {
      operators.push(op);
    }
  }
  for (const op of proseOnly.match(PROSE_OPERATOR_RE) ?? []) {
    operators.push(op);
  }

  // Code identifiers (all non-keyword ids in code snippets/backticks + camelCase/snake_case/call() in prose)
  const codeIdentifiers: string[] = [];
  if (combinedCode) {
    for (const id of combinedCode.match(IDENTIFIER_RE) ?? []) {
      const lower = id.toLowerCase();
      if (!CODE_KEYWORDS.has(lower)) {
        codeIdentifiers.push(lower);
      }
    }
  }
  // Detect function calls, camelCase, snake_case, and ALL_CAPS constants in prose.
  const proseCalls = proseOnly.match(/\b[A-Za-z_][A-Za-z0-9_]*\s*\(/g) ?? [];
  for (const c of proseCalls) {
    const name = c.replace(/\s*\($/, '').toLowerCase();
    if (name && !CODE_KEYWORDS.has(name)) codeIdentifiers.push(name);
  }
  const proseSpecialIds = proseOnly.match(/\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[a-z]+_[a-z0-9_]+|[A-Z]{2,}_[A-Z0-9_]+)\b/g) ?? [];
  for (const id of proseSpecialIds) {
    const lower = id.toLowerCase();
    if (!CODE_KEYWORDS.has(lower)) codeIdentifiers.push(lower);
  }

  return {
    numbers: uniqueSorted(numbers),
    operators: uniqueSorted(operators),
    codeIdentifiers: uniqueSorted(codeIdentifiers),
    mathExpressions: uniqueSorted(mathExprs),
  };
}

function arrayEquals(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Returns true when two questions differ in any numeric, operator, code, or math entity. */
export function haveDifferentEntitySignatures(a: EntitySignature, b: EntitySignature): boolean {
  return (
    !arrayEquals(a.numbers, b.numbers) ||
    !arrayEquals(a.operators, b.operators) ||
    !arrayEquals(a.codeIdentifiers, b.codeIdentifiers) ||
    !arrayEquals(a.mathExpressions, b.mathExpressions)
  );
}

function entitySignatureKey(sig: EntitySignature): string {
  return JSON.stringify(sig);
}

/** Normalized character n-gram Jaccard similarity (default n = 4). */
export function charNgramJaccard(a: string, b: string, n = CHAR_NGRAM_SIZE): number {
  const na = normalizeTextForNgrams(a);
  const nb = normalizeTextForNgrams(b);
  if (na === nb) return 1;
  if (!na || !nb) return 0;

  const toNgrams = (s: string): Set<string> => {
    const set = new Set<string>();
    if (s.length < n) {
      set.add(s);
      return set;
    }
    for (let i = 0; i <= s.length - n; i++) {
      set.add(s.slice(i, i + n));
    }
    return set;
  };

  const setA = toNgrams(na);
  const setB = toNgrams(nb);
  let intersection = 0;
  for (const gram of setA) {
    if (setB.has(gram)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function fullQuestionText(q: DedupeableQuestion): string {
  const parts = [q.text ?? ''];
  if (q.codeSnippet && q.codeSnippet.trim().length > 0 && !q.text.includes(q.codeSnippet.trim())) {
    parts.push(q.codeSnippet.trim());
  }
  return parts.join('\n');
}

/** Sync Layer 1 dedupe check for two questions. */
export function isLayer1Duplicate(
  a: DedupeableQuestion,
  b: DedupeableQuestion,
  threshold = CHAR_NGRAM_DUP_THRESHOLD
): boolean {
  const sigA = extractEntitySignature(a.text, a.codeSnippet);
  const sigB = extractEntitySignature(b.text, b.codeSnippet);
  if (haveDifferentEntitySignatures(sigA, sigB)) return false;

  const fullA = fullQuestionText(a);
  const fullB = fullQuestionText(b);
  if (normalizeTextForNgrams(fullA) === normalizeTextForNgrams(fullB)) return true;
  return charNgramJaccard(fullA, fullB, CHAR_NGRAM_SIZE) >= threshold;
}

/** Pure synchronous Layer 1 deduplication. */
export function dedupeQuestionsLayer1<T extends DedupeableQuestion>(
  existing: T[],
  incoming: T[],
  threshold = CHAR_NGRAM_DUP_THRESHOLD
): { kept: T[]; dropped: number } {
  const seen: Array<{ item: T; sig: EntitySignature; full: string }> = existing.map((item) => ({
    item,
    sig: extractEntitySignature(item.text, item.codeSnippet),
    full: fullQuestionText(item),
  }));
  const kept: T[] = [];
  let dropped = 0;

  for (const candidate of incoming) {
    const sig = extractEntitySignature(candidate.text, candidate.codeSnippet);
    const full = fullQuestionText(candidate);
    const normFull = normalizeTextForNgrams(full);

    const isDup = seen.some((prev) => {
      if (haveDifferentEntitySignatures(prev.sig, sig)) return false;
      if (normalizeTextForNgrams(prev.full) === normFull) return true;
      return charNgramJaccard(prev.full, full, CHAR_NGRAM_SIZE) >= threshold;
    });

    if (isDup) {
      dropped++;
      continue;
    }
    kept.push(candidate);
    seen.push({ item: candidate, sig, full });
  }

  return { kept, dropped };
}

/**
 * Two-layer semantic deduplication (Layer 1 char 4-gram Jaccard + entity diff guard,
 * then Layer 2 `gemini-embedding-001` 768-dim L2-normalized dot product gated by entity diff guard).
 * Gracefully falls back to Layer 1 when embeddings are unavailable or fail.
 */
export async function dedupeQuestionsSemantic<T extends DedupeableQuestion>(
  existing: T[],
  incoming: T[],
  opts: SemanticDedupeOptions = {}
): Promise<{ kept: T[]; dropped: number; usedEmbeddings: boolean }> {
  const ngramThreshold = opts.ngramThreshold ?? CHAR_NGRAM_DUP_THRESHOLD;
  const embeddingThreshold = opts.embeddingThreshold ?? EMBEDDING_DUP_THRESHOLD;

  // Layer 1 fast pass
  const l1 = dedupeQuestionsLayer1(existing, incoming, ngramThreshold);
  if (l1.kept.length === 0 || opts.enableEmbeddings === false) {
    return { kept: l1.kept, dropped: l1.dropped, usedEmbeddings: false };
  }

  // Group items by entity signature key. Only signatures with >= 2 items across
  // (existing ∪ l1.kept) where at least one item is in l1.kept need embeddings.
  const combined = [
    ...existing.map((item) => ({
      item,
      isIncoming: false,
      full: fullQuestionText(item),
      sig: extractEntitySignature(item.text, item.codeSnippet),
    })),
    ...l1.kept.map((item) => ({
      item,
      isIncoming: true,
      full: fullQuestionText(item),
      sig: extractEntitySignature(item.text, item.codeSnippet),
    })),
  ];

  const byKey = new Map<string, number[]>();
  combined.forEach((entry, idx) => {
    const key = entitySignatureKey(entry.sig);
    const list = byKey.get(key) ?? [];
    list.push(idx);
    byKey.set(key, list);
  });

  const indicesToEmbed = new Set<number>();
  for (const idxs of byKey.values()) {
    if (idxs.length >= 2 && idxs.some((i) => combined[i].isIncoming)) {
      for (const i of idxs) indicesToEmbed.add(i);
    }
  }

  if (indicesToEmbed.size < 2) {
    return { kept: l1.kept, dropped: l1.dropped, usedEmbeddings: false };
  }

  const orderedIndices = [...indicesToEmbed].sort((a, b) => a - b);
  const textsToEmbed = orderedIndices.map((i) => combined[i].full);

  const embedFn =
    opts.embedFn ??
    ((texts: string[]) =>
      embedTextsBatch(texts, {
        taskType: 'SEMANTIC_SIMILARITY',
        outputDimensionality: DEFAULT_EMBEDDING_DIMENSIONS,
      }));

  let vectors: Array<Float32Array | null> | null = null;
  try {
    vectors = await embedFn(textsToEmbed);
  } catch {
    vectors = null;
  }

  if (!vectors || vectors.length !== orderedIndices.length) {
    return { kept: l1.kept, dropped: l1.dropped, usedEmbeddings: false };
  }

  const vectorByIndex = new Map<number, Float32Array>();
  let hasAnyVector = false;
  orderedIndices.forEach((origIdx, pos) => {
    const v = vectors![pos];
    if (v && v.length > 0) {
      vectorByIndex.set(origIdx, v);
      hasAnyVector = true;
    }
  });

  if (!hasAnyVector) {
    return { kept: l1.kept, dropped: l1.dropped, usedEmbeddings: false };
  }

  const acceptedIndices: number[] = [];
  const kept: T[] = [];
  let dropped = l1.dropped;

  for (let idx = 0; idx < combined.length; idx++) {
    const entry = combined[idx];
    if (!entry.isIncoming) {
      acceptedIndices.push(idx);
      continue;
    }

    const candVec = vectorByIndex.get(idx);
    let isDup = false;
    if (candVec) {
      for (const prevIdx of acceptedIndices) {
        const prev = combined[prevIdx];
        // Entity diff guard strictly prevents collapsing differing STEM variants.
        if (haveDifferentEntitySignatures(prev.sig, entry.sig)) continue;
        const prevVec = vectorByIndex.get(prevIdx);
        if (!prevVec || prevVec.length !== candVec.length) continue;
        if (cosineSimilarityNormalized(prevVec, candVec) >= embeddingThreshold) {
          isDup = true;
          break;
        }
      }
    }

    if (isDup) {
      dropped++;
      continue;
    }
    acceptedIndices.push(idx);
    kept.push(entry.item);
  }

  return { kept, dropped, usedEmbeddings: true };
}

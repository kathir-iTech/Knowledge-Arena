/**
 * Pure, dependency-free MCQ quality & syntax validator for AI PDF Forge v2.
 *
 * Enforces:
 * - No meta-options ("All of the above", "None of the above", "Both A and B", "A and B", etc.)
 * - Balanced math delimiters ($...$, $$...$$, \(...\), \[...\]) ignoring prose currency ($5 to $10)
 * - Balanced LaTeX braces ({}) inside math segments (no katex dependency)
 * - Balanced (), {}, [] delimiters in codeSnippet (ignoring string literals and comments)
 * - Length & lexical cueing warnings
 * - Deterministic / injectable-RNG Fisher-Yates option shuffle updating correctAnswerIndex
 */

export interface McqCandidate {
  text: string;
  options: string[];
  correctAnswerIndex: number;
  codeSnippet?: string;
}

export interface McqValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

const META_OPTION_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  {
    label: 'all of the above',
    re: /^all\s+(?:of\s+)?the\s+(?:above|below|mentioned|following|given|options|choices)\b/,
  },
  {
    label: 'none of the above',
    re: /^none\s+(?:of\s+)?the\s+(?:above|below|mentioned|following|given|options|choices)\b/,
  },
  {
    label: 'all/none above',
    re: /^(?:all|none)\s+above\b/,
  },
  {
    label: 'all/none of these',
    re: /^(?:all|none)\s+of\s+these\b/,
  },
  {
    label: 'all/none are correct',
    re: /^(?:all|none)\s+(?:are|is)\s+(?:correct|true|valid)\b/,
  },
  {
    label: 'both X and Y',
    re: /^both\s+(?:\(?[a-d]\)?|options?\s+[a-d])\s+(?:and|&)\s+(?:\(?[a-d]\)?|options?\s+[a-d])(?:\s+(?:only|are\s+(?:correct|true|valid)))?$/,
  },
  {
    label: 'both of the above/following',
    re: /^both\s+(?:of\s+)?the\s+(?:above|following|options|choices)\b/,
  },
  {
    label: 'X and Y option reference',
    re: /^(?:only\s+)?(?:\(?[a-d]\)?|options?\s+[a-d])\s+(?:and|&)\s+(?:\(?[a-d]\)?|options?\s+[a-d])(?:\s+(?:only|are\s+(?:correct|true|valid)))?$/,
  },
  {
    label: 'either/neither X or/nor Y',
    re: /^(?:either|neither)\s+(?:\(?[a-d]\)?|options?\s+[a-d])\s+(?:or|nor)\s+(?:\(?[a-d]\)?|options?\s+[a-d])(?:\s+only)?$/,
  },
  {
    label: 'multi-option list reference',
    re: /^(?:\(?[a-d]\)?\s*,\s*)+\(?[a-d]\)?\s*(?:,?\s*(?:and|&)\s*\(?[a-d]\)?)(?:\s+only)?$/,
  },
];

const STOPWORDS = new Set([
  'about', 'after', 'again', 'being', 'between', 'could', 'during', 'every',
  'first', 'found', 'given', 'great', 'having', 'including', 'known', 'large',
  'likely', 'might', 'never', 'often', 'other', 'should', 'since', 'small',
  'sometimes', 'still', 'their', 'there', 'these', 'thing', 'think', 'those',
  'through', 'under', 'using', 'value', 'values', 'where', 'which', 'while',
  'within', 'without', 'would',
]);

const ABSOLUTE_WORDS_RE = /\b(?:always|never|only|exclusively|all|none|must\s+always|impossible)\b/i;
const HEDGED_WORDS_RE = /\b(?:may|might|typically|usually|often|generally|sometimes|can|tends?\s+to)\b/i;

/** Returns the matched meta-option rule label if banned, otherwise null. */
export function hasBannedMetaOption(option: string): string | null {
  const normalized = option
    .toLowerCase()
    .trim()
    .replace(/[.!;:]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!normalized) return null;
  for (const rule of META_OPTION_PATTERNS) {
    if (rule.re.test(normalized)) {
      return rule.label;
    }
  }
  return null;
}

/** Strips fenced code blocks and double/single backtick inline code spans so shell/template `$` is ignored. */
function stripCodeSpans(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (m) => ' '.repeat(m.length))
    .replace(/``[\s\S]*?``/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`]*`/g, (m) => ' '.repeat(m.length));
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

/** Checks unescaped `{` and `}` balance inside a LaTeX math segment. */
export function hasBalancedLatexBraces(segment: string): boolean {
  let depth = 0;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === '{' && !isEscaped(segment, i)) {
      depth++;
    } else if (ch === '}' && !isEscaped(segment, i)) {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function isStandaloneCurrencyToken(text: string, dollarIndex: number): boolean {
  // Preceded immediately by a word char or backslash -> unlikely standalone currency.
  if (dollarIndex > 0 && /[A-Za-z0-9_\\]/.test(text[dollarIndex - 1])) {
    return false;
  }
  const after = text.slice(dollarIndex + 1);
  // Matches `$5`, `$10.99`, `$1,250`, `$5k`, `$100M` followed by whitespace, punctuation, or end.
  // Rejects math expressions starting with a digit like `$5+3$`, `$2x$`, `$5 = x$`.
  const m = after.match(/^(?:\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?:[kKmMbB])?(?=$|[\s,.;:!?)\]/—–-])/);
  if (!m) return false;
  const tail = after.slice(m[0].length);
  // If followed immediately by a math operator after spaces (e.g. `$5 + 3$` or `$5 = x$`), treat as math.
  if (/^\s*(?:[+\-*/=<>^_×÷≤≥≠]|\\(?:times|cdot|div|pm|leq|le|geq|ge|neq|ne|approx|equiv|to))/.test(tail)) {
    return false;
  }
  return true;
}

/**
 * Validates balanced math delimiters (`$$...$$`, `\[...\]`, `\(...\)`, `$...$`)
 * and LaTeX brace `{}` balance inside math segments, ignoring prose currency like `$5 to $10`.
 */
export function checkMathBalance(rawText: string): string[] {
  const errors: string[] = [];
  const text = stripCodeSpans(rawText);
  const mathSegments: string[] = [];

  // Mask consumed regions with spaces so `$...$` checks only remaining text.
  const chars = text.split('');
  const maskRange = (start: number, end: number) => {
    for (let k = start; k < end; k++) chars[k] = ' ';
  };

  // 1. Check `\[...\]`
  let i = 0;
  let openBracket = -1;
  while (i < text.length - 1) {
    if (text[i] === '\\' && text[i + 1] === '[' && !isEscaped(text, i)) {
      if (openBracket !== -1) {
        errors.push('Nested or unclosed \\[ math delimiter.');
      }
      openBracket = i;
      i += 2;
      continue;
    }
    if (text[i] === '\\' && text[i + 1] === ']' && !isEscaped(text, i)) {
      if (openBracket === -1) {
        errors.push('Unmatched \\] math delimiter.');
      } else {
        mathSegments.push(text.slice(openBracket + 2, i));
        maskRange(openBracket, i + 2);
        openBracket = -1;
      }
      i += 2;
      continue;
    }
    i++;
  }
  if (openBracket !== -1) {
    errors.push('Unclosed \\[ math delimiter.');
    mathSegments.push(text.slice(openBracket + 2));
    maskRange(openBracket, text.length);
  }

  // 2. Check `\(...\)`
  const afterBracket = chars.join('');
  i = 0;
  let openParen = -1;
  while (i < afterBracket.length - 1) {
    if (afterBracket[i] === '\\' && afterBracket[i + 1] === '(' && !isEscaped(afterBracket, i)) {
      if (openParen !== -1) {
        errors.push('Nested or unclosed \\( math delimiter.');
      }
      openParen = i;
      i += 2;
      continue;
    }
    if (afterBracket[i] === '\\' && afterBracket[i + 1] === ')' && !isEscaped(afterBracket, i)) {
      if (openParen === -1) {
        errors.push('Unmatched \\) math delimiter.');
      } else {
        mathSegments.push(afterBracket.slice(openParen + 2, i));
        maskRange(openParen, i + 2);
        openParen = -1;
      }
      i += 2;
      continue;
    }
    i++;
  }
  if (openParen !== -1) {
    errors.push('Unclosed \\( math delimiter.');
    mathSegments.push(afterBracket.slice(openParen + 2));
    maskRange(openParen, afterBracket.length);
  }

  // 3. Check `$$...$$`
  const afterParens = chars.join('');
  const doublePositions: number[] = [];
  i = 0;
  while (i < afterParens.length - 1) {
    if (afterParens[i] === '$' && afterParens[i + 1] === '$' && !isEscaped(afterParens, i)) {
      doublePositions.push(i);
      i += 2;
      continue;
    }
    i++;
  }
  if (doublePositions.length % 2 !== 0) {
    errors.push('Unbalanced $$ display math delimiter.');
  }
  for (let p = 0; p + 1 < doublePositions.length; p += 2) {
    const start = doublePositions[p];
    const end = doublePositions[p + 1];
    mathSegments.push(afterParens.slice(start + 2, end));
    maskRange(start, end + 2);
  }
  if (doublePositions.length % 2 !== 0) {
    const last = doublePositions[doublePositions.length - 1];
    mathSegments.push(afterParens.slice(last + 2));
    maskRange(last, afterParens.length);
  }

  // 4. Check single `$...$` while ignoring prose currency like `$5 to $10` or `$25`.
  const remaining = chars.join('');
  const dollarPositions: number[] = [];
  for (let idx = 0; idx < remaining.length; idx++) {
    if (remaining[idx] === '$' && !isEscaped(remaining, idx)) {
      dollarPositions.push(idx);
    }
  }

  // Filter out clear prose currency tokens when paired or isolated.
  const mathDollars: number[] = [];
  let di = 0;
  while (di < dollarPositions.length) {
    const pos = dollarPositions[di];
    const nextPos = di + 1 < dollarPositions.length ? dollarPositions[di + 1] : -1;
    if (isStandaloneCurrencyToken(remaining, pos)) {
      if (nextPos !== -1) {
        const between = remaining.slice(pos + 1, nextPos);
        // e.g. `$5 to $10`, `$10 and $20`, `$5-$10`
        if (/^(?:\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?:[kKmMbB])?(?:\s+(?:to|and|or|vs\.?|versus|minus|through|per|up\s+to)\s+|\s*[-–—]\s*)/i.test(between)) {
          di++;
          continue;
        }
        // If this `$5` is unpaired or the next `$` starts another currency phrase with no math content between, skip it.
        if (isStandaloneCurrencyToken(remaining, nextPos) && !/[=<>+\-*/^_\\{}]/.test(between)) {
          di++;
          continue;
        }
        // Odd total count and trailing currency amount (e.g. `costs $50`).
        if ((dollarPositions.length - di) % 2 === 1) {
          di++;
          continue;
        }
      } else {
        di++;
        continue;
      }
    }
    mathDollars.push(pos);
    di++;
  }

  if (mathDollars.length % 2 !== 0) {
    errors.push('Unbalanced $ inline math delimiter.');
    if (mathDollars.length > 0) {
      mathSegments.push(remaining.slice(mathDollars[mathDollars.length - 1] + 1));
    }
  }
  for (let p = 0; p + 1 < mathDollars.length; p += 2) {
    mathSegments.push(remaining.slice(mathDollars[p] + 1, mathDollars[p + 1]));
  }

  // 5. Check LaTeX brace `{}` balance inside every extracted math segment.
  for (const seg of mathSegments) {
    if (!hasBalancedLatexBraces(seg)) {
      errors.push('Unbalanced LaTeX braces {} inside math expression.');
      break;
    }
  }

  return errors;
}

/**
 * Checks balanced `()`, `{}`, and `[]` delimiters in a code snippet,
 * ignoring single/double/template string literals and line/block comments.
 */
export function checkCodeDelimiterBalance(code: string): string[] {
  if (!code || !code.trim()) return [];
  const errors: string[] = [];
  const stack: Array<{ ch: string; expected: string }> = [];
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  const closers = new Set([')', '}', ']']);

  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1] ?? '';

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === '\\') { i++; continue; }
      if (ch === '`') inBacktick = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '#' && (i === 0 || code[i - 1] === '\n' || /\s/.test(code[i - 1]))) {
      inLineComment = true;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inBacktick = true; continue; }

    if (ch in pairs) {
      stack.push({ ch, expected: pairs[ch] });
    } else if (closers.has(ch)) {
      const top = stack.pop();
      if (!top) {
        errors.push(`Unmatched '${ch}' in codeSnippet.`);
        return errors;
      }
      if (top.expected !== ch) {
        errors.push(`Mismatched delimiter '${ch}' for '${top.ch}' in codeSnippet.`);
        return errors;
      }
    }
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1].ch;
    errors.push(`Unclosed '${unclosed}' in codeSnippet.`);
  }
  return errors;
}

function contentWords(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 5 && !STOPWORDS.has(w));
  return new Set(words);
}

/**
 * Flags test-wiseness cueing warnings (length bias and lexical/absolute cueing).
 */
export function checkLengthAndLexicalCueing(q: McqCandidate): string[] {
  const warnings: string[] = [];
  if (
    !Array.isArray(q.options) ||
    q.options.length < 2 ||
    q.correctAnswerIndex < 0 ||
    q.correctAnswerIndex >= q.options.length
  ) {
    return warnings;
  }

  const correct = (q.options[q.correctAnswerIndex] ?? '').trim();
  const distractors = q.options
    .filter((_, i) => i !== q.correctAnswerIndex)
    .map((o) => (o ?? '').trim());

  const avgDistractorLen =
    distractors.reduce((sum, d) => sum + d.length, 0) / Math.max(1, distractors.length);
  if (correct.length >= 40 && avgDistractorLen > 0 && correct.length > avgDistractorLen * 1.8) {
    warnings.push(
      `Length cueing warning: correct option (${correct.length} chars) is >1.8x average distractor length (${Math.round(avgDistractorLen)} chars).`
    );
  }

  // Lexical echo cueing: correct option echoes >= 2 distinctive stem words while every distractor echoes 0.
  const stemWords = contentWords(q.text);
  if (stemWords.size >= 2) {
    const overlapCount = (opt: string) => {
      let count = 0;
      for (const w of contentWords(opt)) {
        if (stemWords.has(w)) count++;
      }
      return count;
    };
    const correctOverlap = overlapCount(correct);
    const maxDistractorOverlap = Math.max(0, ...distractors.map(overlapCount));
    if (correctOverlap >= 2 && maxDistractorOverlap === 0) {
      warnings.push(
        'Lexical cueing warning: correct option echoes multiple stem keywords absent from all distractors.'
      );
    }
  }

  // Hedging vs absolute giveaway: all distractors use absolute words while correct option hedges.
  if (
    distractors.length >= 2 &&
    distractors.every((d) => ABSOLUTE_WORDS_RE.test(d)) &&
    HEDGED_WORDS_RE.test(correct) &&
    !ABSOLUTE_WORDS_RE.test(correct)
  ) {
    warnings.push(
      'Lexical cueing warning: all distractors use absolute terms while the correct option uses hedged phrasing.'
    );
  }

  return warnings;
}

/** Deterministic PRNG (Mulberry32) useful for reproducible shuffling in tests. */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Fisher-Yates shuffle for MCQ options that preserves the correct option via
 * an updated `correctAnswerIndex`. Pure (does not mutate input).
 */
export function shuffleMcqOptions<T extends { options: string[]; correctAnswerIndex: number }>(
  question: T,
  rng: () => number = Math.random
): T {
  const items = question.options.map((text, index) => ({
    text,
    isCorrect: index === question.correctAnswerIndex,
  }));
  for (let i = items.length - 1; i > 0; i--) {
    const r = Math.max(0, Math.min(0.999999999999, rng()));
    const j = Math.floor(r * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  const newCorrectIndex = items.findIndex((item) => item.isCorrect);
  return {
    ...question,
    options: items.map((item) => item.text),
    correctAnswerIndex: newCorrectIndex >= 0 ? newCorrectIndex : question.correctAnswerIndex,
  };
}

/** Full validation gate for a single MCQ candidate. */
export function validateMcqQuestion(q: McqCandidate): McqValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!q.text || q.text.trim().length < 5) {
    errors.push('Question stem is empty or too short (min 5 chars).');
  }
  if (!Array.isArray(q.options) || q.options.length < 2) {
    errors.push('Question must have at least 2 options.');
  } else {
    if (q.options.length !== 4) {
      warnings.push(`Question has ${q.options.length} options (expected 4).`);
    }
    const seen = new Set<string>();
    q.options.forEach((opt, i) => {
      const trimmed = (opt ?? '').trim();
      if (!trimmed) {
        errors.push(`Option ${String.fromCharCode(65 + i)} is empty.`);
        return;
      }
      const norm = trimmed.toLowerCase();
      if (seen.has(norm)) {
        errors.push(`Option ${String.fromCharCode(65 + i)} duplicates another option.`);
      }
      seen.add(norm);

      const meta = hasBannedMetaOption(trimmed);
      if (meta) {
        errors.push(`Option ${String.fromCharCode(65 + i)} uses banned meta-option ("${meta}").`);
      }

      const optMathErrors = checkMathBalance(trimmed);
      for (const err of optMathErrors) {
        errors.push(`Option ${String.fromCharCode(65 + i)}: ${err}`);
      }
    });

    if (
      typeof q.correctAnswerIndex !== 'number' ||
      !Number.isInteger(q.correctAnswerIndex) ||
      q.correctAnswerIndex < 0 ||
      q.correctAnswerIndex >= q.options.length
    ) {
      errors.push('correctAnswerIndex is out of range.');
    }
  }

  if (q.text) {
    for (const err of checkMathBalance(q.text)) {
      errors.push(`Stem: ${err}`);
    }
  }
  if (q.codeSnippet && q.codeSnippet.trim().length > 0) {
    errors.push(...checkCodeDelimiterBalance(q.codeSnippet));
  }

  warnings.push(...checkLengthAndLexicalCueing(q));

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

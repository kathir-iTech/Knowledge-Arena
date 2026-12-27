/**
 * Pure, dependency-free helpers for AI payload safety, text chunking,
 * and context-aware JSON repair.
 */

const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpe?g|webp|gif);base64,(?=\s*[A-Za-z0-9+/])[A-Za-z0-9+/=\s]+$/i;

/**
 * Validates that an image reference is strictly an inline base64 raster image
 * data URI (`png`, `jpg`/`jpeg`, `webp`, `gif`), preventing server-side SSRF
 * via Genkit's media downloader and SVG/HTML XSS payloads.
 */
export function isSafeImageDataUri(uri: unknown): uri is string {
  if (typeof uri !== 'string') return false;
  const trimmed = uri.trim();
  if (trimmed.length === 0 || trimmed.length > 6 * 1024 * 1024) return false;
  return SAFE_DATA_IMAGE_RE.test(trimmed);
}

/**
 * Sanitizes untrusted text fields interpolated into AI prompts: strips control
 * characters (keeping newlines/tabs), escapes prompt-boundary tag tokens, and
 * bounds total character length.
 */
export function sanitizePromptField(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/<\/?(?:user_input|quiz_context|system|instruction)\b[^>]*>/gi, '[redacted-tag]')
    .trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/**
 * Strips markdown code fences (including when preceded by conversational prose),
 * fixes trailing commas, and repairs single-quoted JSON keys/values without
 * corrupting apostrophes inside already double-quoted JSON strings.
 */
export function repairJson(raw: string): string {
  let cleaned = raw.trim();

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  } else if (cleaned.startsWith('```')) {
    const firstNewline = cleaned.indexOf('\n');
    if (firstNewline > 0) {
      cleaned = cleaned.slice(firstNewline + 1);
    }
    const lastFence = cleaned.lastIndexOf('```');
    if (lastFence >= 0) {
      cleaned = cleaned.slice(0, lastFence).trim();
    }
  }

  try {
    JSON.parse(cleaned);
    return cleaned;
  } catch {
    // State-machine repair: respects string literals so apostrophes inside
    // double-quoted values ("Newton's law") are never replaced with quotes.
    const out: string[] = [];
    let inDouble = false;
    let inSingle = false;
    let escaped = false;

    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (escaped) {
        out.push(ch);
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out.push(ch);
        escaped = true;
        continue;
      }
      if (inDouble) {
        if (ch === '"') inDouble = false;
        out.push(ch === '\n' ? '\\n' : ch === '\r' ? '' : ch);
        continue;
      }
      if (inSingle) {
        if (ch === "'") {
          inSingle = false;
          out.push('"');
        } else if (ch === '"') {
          out.push('\\"');
        } else {
          out.push(ch === '\n' ? '\\n' : ch === '\r' ? '' : ch);
        }
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        out.push(ch);
      } else if (ch === "'") {
        inSingle = true;
        out.push('"');
      } else {
        out.push(ch);
      }
    }

    let repaired = out.join('');
    repaired = repaired.replace(/,(\s*[}\]])/g, '$1');

    try {
      JSON.parse(repaired);
      return repaired;
    } catch {
      const objectMatch = repaired.match(/\{[\s\S]*\}/);
      if (objectMatch) {
        const candidate = objectMatch[0].replace(/,(\s*[}\]])/g, '$1');
        try {
          JSON.parse(candidate);
          return candidate;
        } catch {
          const compact = candidate.replace(/[\u0000-\u001F]+/g, ' ').trim();
          try {
            JSON.parse(compact);
            return compact;
          } catch {
            return raw;
          }
        }
      }
      return raw;
    }
  }
}

/**
 * Splits extracted document text into bounded chunks <= `maxChunkSize` chars
 * while preserving paragraph/newline boundaries and hard-splitting oversized
 * unpunctuated segments (e.g. tables, slides, code listings).
 */
export function chunkText(text: string, maxChunkSize: number): string[] {
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(/([^\n \t])[ \t]+/g, '$1 ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!normalized) return [];
  if (normalized.length <= maxChunkSize) return [normalized];

  const segments = normalized.match(/[^.!?\n]+[.!?\n]*/g) || [normalized];
  const chunks: string[] = [];
  let current = '';

  const flushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) chunks.push(trimmed);
    current = '';
  };

  for (const segment of segments) {
    if (segment.length > maxChunkSize) {
      flushCurrent();
      let offset = 0;
      while (offset < segment.length) {
        let end = Math.min(segment.length, offset + maxChunkSize);
        if (end < segment.length) {
          const lastSpace = segment.lastIndexOf(' ', end);
          if (lastSpace > offset + Math.floor(maxChunkSize * 0.5)) {
            end = lastSpace + 1;
          }
        }
        const piece = segment.slice(offset, end).trim();
        if (piece.length > 0) chunks.push(piece);
        offset = end;
      }
      continue;
    }

    if ((current + segment).length > maxChunkSize && current.length > 0) {
      flushCurrent();
      current = segment;
    } else {
      current += segment;
    }
  }

  flushCurrent();
  return chunks;
}

/**
 * Returns true when a text chunk consists predominantly of Table-of-Contents /
 * syllabus index entries (repeated dot-leaders or numbered headings followed by
 * bare page numbers) rather than substantive instructional content.
 */
export function isTocHeavyChunk(chunk: string): boolean {
  const trimmed = chunk.trim();
  if (trimmed.length < 200) return false;

  const dotLeaders = (trimmed.match(/(?:\.\s*){4,}/g) || []).length;
  if (dotLeaders >= 8) {
    const nonLeaderLength = trimmed.replace(/(?:\.\s*){4,}/g, ' ').trim().length;
    if (dotLeaders * 12 >= nonLeaderLength * 0.25) return true;
  }

  const tocEntryMatches = trimmed.match(/(?:^|\s)\d+(?:\.\d+)*\s+[^.!?\n]{3,90}?\s+\d{1,4}(?=\s|$)/g) || [];
  if (tocEntryMatches.length >= 10) {
    const matchedChars = tocEntryMatches.reduce((sum, m) => sum + m.length, 0);
    if (matchedChars / trimmed.length >= 0.45) return true;
  }

  return false;
}

/**
 * Filters out Table-of-Contents-only chunks when substantive body chunks exist
 * so textbooks don't spend AI calls generating questions from page numbers.
 */
export function selectPreferredForgeChunks(chunks: string[]): string[] {
  if (chunks.length <= 1) return chunks;
  const substantive = chunks.filter((c) => !isTocHeavyChunk(c));
  return substantive.length > 0 ? substantive : chunks;
}

/**
 * Selects a chunk index spread evenly across the full document so multi-tick
 * quizzes sample early, middle, and late chapters instead of only Unit 1.
 */
export function spreadChunkIndex(tickIndex: number, totalChunks: number): number {
  if (totalChunks <= 1) return 0;
  const idx = ((tickIndex % totalChunks) + totalChunks) % totalChunks;
  // Find a stride coprime-friendly spread (~37% jump) or fall back to sequential for tiny docs.
  if (totalChunks <= 2) return idx;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  let stride = Math.max(2, Math.floor(totalChunks * 0.37));
  while (stride < totalChunks && gcd(stride, totalChunks) !== 1) {
    stride++;
  }
  if (gcd(stride, totalChunks) !== 1) stride = 1;
  return (idx * stride) % totalChunks;
}

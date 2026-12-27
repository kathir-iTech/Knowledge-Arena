/**
 * Pure, dependency-free PII warning scanner for extracted document text.
 *
 * Detects potential emails, phone numbers (India & international),
 * Aadhaar-like 12-digit patterns, and student register/roll numbers.
 * Returns counts and redacted snippets ONLY — raw PII is never returned or stored.
 */

export type PiiCategory = 'email' | 'phone' | 'aadhaar' | 'student_id';

export interface PiiFinding {
  category: PiiCategory;
  count: number;
  redactedSnippets: string[];
}

export interface PiiScanResult {
  hasPii: boolean;
  totalCount: number;
  counts: Record<PiiCategory, number>;
  findings: PiiFinding[];
}

interface MatchedSpan {
  category: PiiCategory;
  start: number;
  end: number;
}

const MAX_SNIPPETS_PER_CATEGORY = 3;
const SNIPPET_CONTEXT_CHARS = 16;

const REDACTION_TOKENS: Record<PiiCategory, string> = {
  email: '[REDACTED_EMAIL]',
  phone: '[REDACTED_PHONE]',
  aadhaar: '[REDACTED_AADHAAR]',
  student_id: '[REDACTED_STUDENT_ID]',
};

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const AADHAAR_RE = /(?<!\d)[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g;
const PHONE_IN_RE = /(?<!\d)(?:\+91[\s.-]?|0)?[6-9]\d{4}[\s.-]?\d{5}(?!\d)/g;
const PHONE_INTL_RE = /(?<!\d)\+[1-9]\d{0,2}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?!\d)/g;
const STUDENT_ID_LABELED_RE =
  /\b(?:reg(?:ister(?:ation)?)?|roll|enrollment|enrolment|usn|ht\s*no|hall\s*ticket|student\s*id|adm(?:ission)?\s*no|id\s*no)\.?\s*(?:no\.?|number|#|:)?\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9/-]{4,18}\d)\b/gi;
// Matches typical Indian college/university register numbers (e.g. 22BCE1234, 21CSE042, 23CS0042, 1MS20CS001, 2023CSB1045)
// while avoiding short course codes such as 25CS301.
const STUDENT_ID_UNLABELED_RE =
  /(?<![A-Za-z0-9])(?:\d{2}[A-Z]{3,4}\d{3,4}|\d{2}[A-Z]{2}\d{4}|\d[A-Z]{2}\d{2}[A-Z]{2}\d{3}|\d{4}[A-Z]{2,4}\d{3,4})(?![A-Za-z0-9])/g;

function overlaps(spans: MatchedSpan[], start: number, end: number): boolean {
  for (const s of spans) {
    if (start < s.end && end > s.start) return true;
  }
  return false;
}

function redactAllSpansInRange(text: string, rangeStart: number, rangeEnd: number, spans: MatchedSpan[]): string {
  const relevant = spans
    .filter((s) => s.start < rangeEnd && s.end > rangeStart)
    .sort((a, b) => a.start - b.start);

  let out = '';
  let cursor = rangeStart;
  for (const s of relevant) {
    const sStart = Math.max(rangeStart, s.start);
    const sEnd = Math.min(rangeEnd, s.end);
    if (sStart > cursor) {
      out += text.slice(cursor, sStart);
    }
    out += REDACTION_TOKENS[s.category];
    cursor = Math.max(cursor, sEnd);
  }
  if (cursor < rangeEnd) {
    out += text.slice(cursor, rangeEnd);
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function scanTextForPii(text: string): PiiScanResult {
  const counts: Record<PiiCategory, number> = {
    email: 0,
    phone: 0,
    aadhaar: 0,
    student_id: 0,
  };

  if (!text || text.trim().length === 0) {
    return { hasPii: false, totalCount: 0, counts, findings: [] };
  }

  const spans: MatchedSpan[] = [];

  const collect = (re: RegExp, category: PiiCategory, accept?: (match: RegExpExecArray) => { start: number; end: number } | null) => {
    const copy = new RegExp(re.source, re.flags);
    let match: RegExpExecArray | null;
    while ((match = copy.exec(text)) !== null) {
      const range = accept ? accept(match) : { start: match.index, end: match.index + match[0].length };
      if (!range || range.end <= range.start) continue;
      if (overlaps(spans, range.start, range.end)) continue;
      spans.push({ category, start: range.start, end: range.end });
      counts[category]++;
    }
  };

  // Scan emails first, then Aadhaar (before phone to avoid double-counting 12-digit numbers), then phones, then student IDs.
  collect(EMAIL_RE, 'email');
  collect(AADHAAR_RE, 'aadhaar');
  collect(PHONE_IN_RE, 'phone', (m) => {
    const digits = m[0].replace(/\D/g, '');
    return digits.length >= 10 && digits.length <= 13
      ? { start: m.index, end: m.index + m[0].length }
      : null;
  });
  collect(PHONE_INTL_RE, 'phone', (m) => {
    const digits = m[0].replace(/\D/g, '');
    return digits.length >= 10 && digits.length <= 15
      ? { start: m.index, end: m.index + m[0].length }
      : null;
  });
  collect(STUDENT_ID_LABELED_RE, 'student_id', (m) => {
    const captured = m[1];
    if (!captured) return null;
    const rel = m[0].lastIndexOf(captured);
    const start = m.index + (rel >= 0 ? rel : 0);
    return { start, end: start + captured.length };
  });
  collect(STUDENT_ID_UNLABELED_RE, 'student_id');

  const categories: PiiCategory[] = ['email', 'phone', 'aadhaar', 'student_id'];
  const findings: PiiFinding[] = [];
  for (const category of categories) {
    if (counts[category] === 0) continue;
    const categorySpans = spans
      .filter((s) => s.category === category)
      .slice(0, MAX_SNIPPETS_PER_CATEGORY);
    const redactedSnippets = categorySpans.map((s) => {
      const ctxStart = Math.max(0, s.start - SNIPPET_CONTEXT_CHARS);
      const ctxEnd = Math.min(text.length, s.end + SNIPPET_CONTEXT_CHARS);
      const prefix = ctxStart > 0 ? '…' : '';
      const suffix = ctxEnd < text.length ? '…' : '';
      return `${prefix}${redactAllSpansInRange(text, ctxStart, ctxEnd, spans)}${suffix}`;
    });
    findings.push({
      category,
      count: counts[category],
      redactedSnippets,
    });
  }

  const totalCount = counts.email + counts.phone + counts.aadhaar + counts.student_id;
  return {
    hasPii: totalCount > 0,
    totalCount,
    counts,
    findings,
  };
}

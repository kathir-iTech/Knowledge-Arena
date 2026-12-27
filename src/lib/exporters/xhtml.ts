import { tokenizeRichText } from '@/components/quiz/rich-text-tokens';

// XML 1.0 forbids C0 control chars except HT (0x09), LF (0x0A), CR (0x0D), plus U+FFFE/U+FFFF and lone surrogates.
const XML_ILLEGAL_CONTROL_RE =
  /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const BARE_CURRENCY_OR_NUMBER_RE =
  /^[+-]?\d[\d.,]*\s*(?:[-–—,/]|to|and|or|per|usd|eur|gbp|inr|rs\.?)?$/i;

const MATH_SIGNAL_RE = /[\\^_{}=<>+\-*/()\[\]|!~']/;
const PROSE_WORD_RE = /\b[a-z]{2,}\b/i;
const DIGIT_PROSE_SUFFIX_RE = /^\d+(?:[.,]\d+)?[a-zA-Z]{2,}$/;

/**
 * Removes characters that are illegal in XML 1.0 documents (including BOMs if requested by caller).
 */
export function stripXmlControlChars(input: string): string {
  return String(input ?? '').replace(XML_ILLEGAL_CONTROL_RE, '');
}

/**
 * Strips illegal XML 1.0 characters and escapes XML special characters for text nodes and attributes.
 */
export function escapeXml(input: string): string {
  return stripXmlControlChars(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Wraps content in an XML CDATA section, safely splitting any embedded `]]>` token.
 */
export function wrapCdata(input: string): string {
  const safe = stripXmlControlChars(input).replace(/\]\]>/g, ']]]]><![CDATA[>');
  return `<![CDATA[${safe}]]>`;
}

/**
 * Guards against prose currency spans matched by the `$...$` inline math regex
 * (for example `"costs $5 to $10"` yields `"$5 to $"`).
 */
export function isLikelyInlineMath(rawToken: string): boolean {
  if (!rawToken.startsWith('$') || !rawToken.endsWith('$') || rawToken.length <= 2) {
    return false;
  }
  const inner = rawToken.slice(1, -1);
  if (!inner || inner !== inner.trim()) {
    return false;
  }
  if (BARE_CURRENCY_OR_NUMBER_RE.test(inner)) {
    return false;
  }
  if (!MATH_SIGNAL_RE.test(inner)) {
    if (/\s/.test(inner) && PROSE_WORD_RE.test(inner)) {
      return false;
    }
    if (DIGIT_PROSE_SUFFIX_RE.test(inner)) {
      return false;
    }
  }
  return true;
}

/**
 * Converts Quorena rich text (code fences, inline code, `$...$` / `$$...$$` math,
 * existing `\(...\)` / `\[...\]` math, and Unicode text) into strictly valid XHTML.
 */
export function richTextToXhtml(
  input: string,
  options?: { wrapInDiv?: boolean },
): string {
  const cleaned = stripXmlControlChars(input);
  const tokens = tokenizeRichText(cleaned);

  const parts = tokens.map((token) => {
    switch (token.type) {
      case 'codeblock': {
        const lang = token.lang ? token.lang.replace(/[^a-zA-Z0-9_+-]/g, '') : '';
        const classAttr = lang ? ` class="language-${escapeXml(lang)}"` : '';
        return `<pre><code${classAttr}>${escapeXml(token.value)}</code></pre>`;
      }
      case 'code':
        return `<code>${escapeXml(token.value)}</code>`;
      case 'math-block': {
        const inner = token.value.slice(2, -2).trim();
        return `\\[${escapeXml(inner)}\\]`;
      }
      case 'math-inline': {
        if (!isLikelyInlineMath(token.value)) {
          return escapeXml(token.value).replace(/\r?\n/g, '<br />');
        }
        const inner = token.value.slice(1, -1);
        return `\\(${escapeXml(inner)}\\)`;
      }
      case 'text':
      default:
        return escapeXml(token.value).replace(/\r?\n/g, '<br />');
    }
  });

  const body = parts.join('');
  if (options?.wrapInDiv) {
    return `<div>${body}</div>`;
  }
  return body;
}

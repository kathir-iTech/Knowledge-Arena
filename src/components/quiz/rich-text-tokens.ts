export type RichTextToken =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'codeblock'; value: string; lang?: string }
  | { type: 'math-inline'; value: string }
  | { type: 'math-block'; value: string };

const RICH_TEXT_RE =
  /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n?([\s\S]*?)```|(\$\$[^$]+\$\$)|(`[^`\n]+`)|(\$[^$\n]+\$)/g;

/**
 * Splits plain text into safe React-renderable tokens for fenced code blocks,
 * inline backtick code, display math ($$...$$), and inline math ($...$).
 * Code delimiters are matched before inline math so expressions such as
 * `price = $5` stay code spans rather than triggering LaTeX parsing.
 */
export function tokenizeRichText(text: string): RichTextToken[] {
  if (!text) return [];
  const tokens: RichTextToken[] = [];
  let lastIndex = 0;

  RICH_TEXT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RICH_TEXT_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }

    if (match[2] !== undefined) {
      const cleaned = match[2].replace(/\r?\n$/, '');
      tokens.push(
        match[1]
          ? { type: 'codeblock', value: cleaned, lang: match[1] }
          : { type: 'codeblock', value: cleaned }
      );
    } else if (match[3] !== undefined && match[3].length > 4) {
      tokens.push({ type: 'math-block', value: match[3] });
    } else if (match[4] !== undefined && match[4].length > 2) {
      tokens.push({ type: 'code', value: match[4].slice(1, -1) });
    } else if (match[5] !== undefined && match[5].length > 2) {
      tokens.push({ type: 'math-inline', value: match[5] });
    } else {
      tokens.push({ type: 'text', value: match[0] });
    }

    lastIndex = RICH_TEXT_RE.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', value: text.slice(lastIndex) });
  }

  return tokens;
}

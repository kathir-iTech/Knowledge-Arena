import { normalizeCorrectIndices, normalizeExportTags, type ExportQuestion } from './types';
import { richTextToXhtml, stripXmlControlChars, wrapCdata } from './xhtml';

const MOODLE_FRACTIONS = [
  100, 90, 83.33333, 80, 75, 70, 66.66667, 60, 50, 40, 33.33333, 30, 25, 20,
  16.66667, 14.28571, 12.5, 11.11111, 10, 5, 0,
];

function formatMoodleFraction(raw: number): string {
  if (raw === 0) return '0';
  const sign = raw < 0 ? -1 : 1;
  const abs = Math.abs(raw);
  for (const allowed of MOODLE_FRACTIONS) {
    if (Math.abs(abs - allowed) < 0.001) {
      return allowed === 0 ? '0' : String(sign * allowed);
    }
  }
  return (sign * abs).toFixed(5).replace(/\.?0+$/, '');
}

function formatPoints(points?: number): string {
  const val = typeof points === 'number' && Number.isFinite(points) && points > 0 ? points : 1;
  return Number.isInteger(val) ? String(val) : val.toFixed(4).replace(/\.?0+$/, '');
}

function deriveQuestionName(q: ExportQuestion, index: number): string {
  const explicit = q.name ? stripXmlControlChars(q.name).trim() : '';
  if (explicit) return explicit.slice(0, 100);
  const plain = stripXmlControlChars(q.text).replace(/\s+/g, ' ').trim();
  const snippet = plain.slice(0, 60);
  return snippet ? `Q${index + 1}: ${snippet}` : `Q${index + 1}`;
}

/**
 * Generates Moodle XML (`<quiz>`) strictly starting with the UTF-8 XML declaration on line 1 (no BOM).
 * Uses two-layer escaping: XHTML conversion + CDATA section wrapping with `]]>` splitting.
 */
export function buildMoodleXml(questions: readonly ExportQuestion[]): string {
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<quiz>'];

  questions.forEach((q, qIdx) => {
    const options = Array.isArray(q.options) ? q.options : [];
    const correctIndices = normalizeCorrectIndices(options.length, undefined, q.correctIndices);
    const correctSet = new Set(correctIndices);
    const isSingle = correctIndices.length <= 1;
    const wrongCount = Math.max(0, options.length - correctIndices.length);

    const correctFraction =
      correctIndices.length > 0
        ? formatMoodleFraction(isSingle ? 100 : 100 / correctIndices.length)
        : '0';
    const wrongFraction =
      !isSingle && wrongCount > 0 ? formatMoodleFraction(-100 / wrongCount) : '0';

    const name = deriveQuestionName(q, qIdx);
    const questionHtml = richTextToXhtml(q.text, { wrapInDiv: true });
    const feedbackHtml = q.explanation ? richTextToXhtml(q.explanation, { wrapInDiv: true }) : '';
    const tags = normalizeExportTags(q.tags);

    lines.push('  <question type="multichoice">');
    lines.push('    <name>');
    lines.push(`      <text>${wrapCdata(name)}</text>`);
    lines.push('    </name>');
    lines.push('    <questiontext format="html">');
    lines.push(`      <text>${wrapCdata(questionHtml)}</text>`);
    lines.push('    </questiontext>');
    lines.push('    <generalfeedback format="html">');
    lines.push(`      <text>${wrapCdata(feedbackHtml)}</text>`);
    lines.push('    </generalfeedback>');
    lines.push(`    <defaultgrade>${formatPoints(q.points)}</defaultgrade>`);
    lines.push('    <penalty>0.3333333</penalty>');
    lines.push('    <hidden>0</hidden>');
    lines.push(`    <single>${isSingle ? 'true' : 'false'}</single>`);
    lines.push('    <shuffleanswers>true</shuffleanswers>');
    lines.push('    <answernumbering>abc</answernumbering>');

    options.forEach((opt, optIdx) => {
      const fraction = correctSet.has(optIdx) ? correctFraction : wrongFraction;
      const optHtml = richTextToXhtml(opt, { wrapInDiv: true });
      lines.push(`    <answer fraction="${fraction}" format="html">`);
      lines.push(`      <text>${wrapCdata(optHtml)}</text>`);
      lines.push('      <feedback format="html"><text></text></feedback>');
      lines.push('    </answer>');
    });

    if (tags.length > 0) {
      lines.push('    <tags>');
      for (const tag of tags) {
        lines.push(`      <tag><text>${wrapCdata(tag)}</text></tag>`);
      }
      lines.push('    </tags>');
    }

    lines.push('  </question>');
  });

  lines.push('</quiz>');
  return `${lines.join('\n')}\n`;
}

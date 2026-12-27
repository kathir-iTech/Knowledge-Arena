import { normalizeCorrectIndices, type ExportQuestion } from './types';
import { escapeXml, richTextToXhtml, stripXmlControlChars } from './xhtml';
import { buildZipStore } from './zip-store';

function sanitizeIdent(raw: string, fallback: string): string {
  const cleaned = stripXmlControlChars(raw)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+/, '')
    .slice(0, 64);
  if (!cleaned) return fallback;
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `id_${cleaned}`;
}

function formatPoints(points?: number): string {
  const val = typeof points === 'number' && Number.isFinite(points) && points > 0 ? points : 1;
  return Number.isInteger(val) ? String(val) : val.toFixed(4).replace(/\.?0+$/, '');
}

function deriveItemTitle(q: ExportQuestion, index: number): string {
  const explicit = q.name ? stripXmlControlChars(q.name).trim() : '';
  if (explicit) return explicit.slice(0, 100);
  const plain = stripXmlControlChars(q.text).replace(/\s+/g, ' ').trim();
  const snippet = plain.slice(0, 60);
  return snippet ? `Q${index + 1}: ${snippet}` : `Q${index + 1}`;
}

export function buildQti12ManifestXml(title: string, assessmentIdent: string): string {
  const manifestIdent = `manifest_${assessmentIdent}`;
  const resourceIdent = `res_${assessmentIdent}`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<manifest identifier="' + escapeXml(manifestIdent) + '" xmlns="http://www.imsglobal.org/xsd/imscp_v1p1" xmlns:imsmd="http://www.imsglobal.org/xsd/imsmd_v1p2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.imsglobal.org/xsd/imscp_v1p1 http://www.imsglobal.org/xsd/imscp_v1p1.xsd http://www.imsglobal.org/xsd/imsmd_v1p2 http://www.imsglobal.org/xsd/imsmd_v1p2p2.xsd">',
    '  <metadata>',
    '    <schema>IMS Content</schema>',
    '    <schemaversion>1.1.3</schemaversion>',
    '    <imsmd:lom>',
    '      <imsmd:general>',
    '        <imsmd:title>',
    `          <imsmd:langstring xml:lang="en">${escapeXml(title)}</imsmd:langstring>`,
    '        </imsmd:title>',
    '      </imsmd:general>',
    '    </imsmd:lom>',
    '  </metadata>',
    '  <organizations/>',
    '  <resources>',
    `    <resource identifier="${escapeXml(resourceIdent)}" type="imsqti_xmlv1p2" href="assessment.xml">`,
    '      <file href="assessment.xml"/>',
    '    </resource>',
    '  </resources>',
    '</manifest>',
    '',
  ].join('\n');
}

export function buildQti12AssessmentXml(
  title: string,
  assessmentIdent: string,
  questions: readonly ExportQuestion[],
): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<questestinterop xmlns="http://www.imsglobal.org/xsd/ims_qtiasiv1p2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.imsglobal.org/xsd/ims_qtiasiv1p2 http://www.imsglobal.org/xsd/ims_qtiasiv1p2p1.xsd">',
    `  <assessment ident="${escapeXml(assessmentIdent)}" title="${escapeXml(title)}">`,
    '    <qtimetadata>',
    '      <qtimetadatafield>',
    '        <fieldlabel>cc_maxattempts</fieldlabel>',
    '        <fieldentry>1</fieldentry>',
    '      </qtimetadatafield>',
    '    </qtimetadata>',
    '    <section ident="root_section">',
  ];

  questions.forEach((q, qIdx) => {
    const options = Array.isArray(q.options) ? q.options : [];
    const correctIndices = normalizeCorrectIndices(options.length, undefined, q.correctIndices);
    const correctSet = new Set(correctIndices);
    const isSingle = correctIndices.length <= 1;
    const itemIdent = sanitizeIdent(q.id || `item_${qIdx + 1}`, `item_${qIdx + 1}`);
    const itemTitle = deriveItemTitle(q, qIdx);
    const questionType = isSingle ? 'multiple_choice_question' : 'multiple_answers_question';
    const cardinality = isSingle ? 'Single' : 'Multiple';
    const answerIdents = options.map((_, optIdx) => `${itemIdent}_opt_${optIdx + 1}`);
    const hasExplanation = Boolean(q.explanation && q.explanation.trim());

    const stemHtml = richTextToXhtml(q.text, { wrapInDiv: true });
    const feedbackHtml = hasExplanation
      ? richTextToXhtml(q.explanation!, { wrapInDiv: true })
      : '';

    lines.push(`      <item ident="${escapeXml(itemIdent)}" title="${escapeXml(itemTitle)}">`);
    lines.push('        <itemmetadata>');
    lines.push('          <qtimetadata>');
    lines.push('            <qtimetadatafield>');
    lines.push('              <fieldlabel>question_type</fieldlabel>');
    lines.push(`              <fieldentry>${questionType}</fieldentry>`);
    lines.push('            </qtimetadatafield>');
    lines.push('            <qtimetadatafield>');
    lines.push('              <fieldlabel>points_possible</fieldlabel>');
    lines.push(`              <fieldentry>${formatPoints(q.points)}</fieldentry>`);
    lines.push('            </qtimetadatafield>');
    lines.push('            <qtimetadatafield>');
    lines.push('              <fieldlabel>original_answer_ids</fieldlabel>');
    lines.push(`              <fieldentry>${escapeXml(answerIdents.join(','))}</fieldentry>`);
    lines.push('            </qtimetadatafield>');
    lines.push('          </qtimetadata>');
    lines.push('        </itemmetadata>');
    lines.push('        <presentation>');
    lines.push('          <material>');
    lines.push(`            <mattext texttype="text/html">${escapeXml(stemHtml)}</mattext>`);
    lines.push('          </material>');
    lines.push(`          <response_lid ident="response1" rcardinality="${cardinality}">`);
    lines.push('            <render_choice>');

    options.forEach((opt, optIdx) => {
      const optHtml = richTextToXhtml(opt, { wrapInDiv: true });
      lines.push(`              <response_label ident="${escapeXml(answerIdents[optIdx])}">`);
      lines.push('                <material>');
      lines.push(`                  <mattext texttype="text/html">${escapeXml(optHtml)}</mattext>`);
      lines.push('                </material>');
      lines.push('              </response_label>');
    });

    lines.push('            </render_choice>');
    lines.push('          </response_lid>');
    lines.push('        </presentation>');
    lines.push('        <resprocessing>');
    lines.push('          <outcomes>');
    lines.push('            <decvar maxvalue="100" minvalue="0" varname="SCORE" vartype="Decimal"/>');
    lines.push('          </outcomes>');

    if (correctIndices.length > 0) {
      lines.push('          <respcondition continue="No">');
      lines.push('            <conditionvar>');
      if (isSingle) {
        const correctIdent = answerIdents[correctIndices[0]];
        lines.push(`              <varequal respident="response1">${escapeXml(correctIdent)}</varequal>`);
      } else {
        lines.push('              <and>');
        options.forEach((_, optIdx) => {
          const optIdent = answerIdents[optIdx];
          if (correctSet.has(optIdx)) {
            lines.push(`                <varequal respident="response1">${escapeXml(optIdent)}</varequal>`);
          } else {
            lines.push(`                <not><varequal respident="response1">${escapeXml(optIdent)}</varequal></not>`);
          }
        });
        lines.push('              </and>');
      }
      lines.push('            </conditionvar>');
      lines.push('            <setvar action="Set" varname="SCORE">100</setvar>');
      if (hasExplanation) {
        lines.push('            <displayfeedback feedbacktype="Response" linkrefid="general_fb"/>');
      }
      lines.push('          </respcondition>');
    } else {
      lines.push('          <respcondition continue="No">');
      lines.push('            <conditionvar><other/></conditionvar>');
      lines.push('            <setvar action="Set" varname="SCORE">0</setvar>');
      if (hasExplanation) {
        lines.push('            <displayfeedback feedbacktype="Response" linkrefid="general_fb"/>');
      }
      lines.push('          </respcondition>');
    }

    if (hasExplanation && correctIndices.length > 0) {
      lines.push('          <respcondition continue="Yes">');
      lines.push('            <conditionvar><other/></conditionvar>');
      lines.push('            <displayfeedback feedbacktype="Response" linkrefid="general_fb"/>');
      lines.push('          </respcondition>');
    }

    lines.push('        </resprocessing>');

    if (hasExplanation) {
      lines.push('        <itemfeedback ident="general_fb">');
      lines.push('          <flow_mat>');
      lines.push('            <material>');
      lines.push(`              <mattext texttype="text/html">${escapeXml(feedbackHtml)}</mattext>`);
      lines.push('            </material>');
      lines.push('          </flow_mat>');
      lines.push('        </itemfeedback>');
    }

    lines.push('      </item>');
  });

  lines.push('    </section>');
  lines.push('  </assessment>');
  lines.push('</questestinterop>');
  return `${lines.join('\n')}\n`;
}

/**
 * Builds a Canvas Classic/New & Brightspace compatible QTI 1.2 content package `.zip`
 * containing `imsmanifest.xml` (with empty `<organizations/>`) and `assessment.xml`.
 */
export function buildQti12Zip(input: {
  id: string;
  title: string;
  questions: readonly ExportQuestion[];
}): Uint8Array {
  const safeTitle = stripXmlControlChars(input.title || 'Quorena Assessment').trim() || 'Quorena Assessment';
  const assessmentIdent = sanitizeIdent(input.id || 'assessment_1', 'assessment_1');
  const manifestXml = buildQti12ManifestXml(safeTitle, assessmentIdent);
  const assessmentXml = buildQti12AssessmentXml(safeTitle, assessmentIdent, input.questions);

  return buildZipStore([
    { name: 'imsmanifest.xml', data: manifestXml },
    { name: 'assessment.xml', data: assessmentXml },
  ]);
}

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { unzipSync, strFromU8 } from 'fflate';
import { richTextToXhtml, isLikelyInlineMath } from '@/lib/exporters/xhtml';
import { buildZipStore, crc32 } from '@/lib/exporters/zip-store';
import { buildMoodleXml } from '@/lib/exporters/moodle-xml';
import { buildQti12Zip } from '@/lib/exporters/qti12';
import { buildGradebookCsv, formatCsvCell } from '@/lib/exporters/gradebook-csv';
import type { ExportQuestion, ExportSubmissionRow } from '@/lib/exporters/types';

const STEM_TORTURE_QUESTIONS: ExportQuestion[] = [
  {
    id: 'q_stem_1',
    name: 'STEM C/Java ]]> Torture\x00\x0BTest',
    text: [
      'தமிழ் வினா: Check `#include <stdio.h>` and `Map<String, List<Integer>>` where a && b.',
      'Condition: arr[mat[i][j]]>0 and inline $x^2 < y$ plus block $$\\frac{a}{b}$$.',
      'Raw math \\(x^2 < y\\) and \\[\\frac{a}{b}\\].',
      'Pricing note: This license costs $5 to $10 per seat (or $5-$10 bulk).',
      'Literal CDATA killer: ]]> must stay safe\x08\x0C\x1F.',
      '```cpp',
      '#include <stdio.h>',
      'if (a && b && arr[mat[i][j]]>0) { /* ]]> */ }',
      '```',
    ].join('\n'),
    options: [
      'Use `Map<String, List<Integer>>` when costs $5 to $10',
      'Check `#include <stdio.h>` with a && b && arr[mat[i][j]]>0',
      'தமிழ் விடை: $x^2 < y$ and ]]>',
      'None of the above',
    ],
    correctIndices: [1],
    explanation: 'Because a && b holds for arr[mat[i][j]]>0 and ]]> is escaped. Price stays $5 to $10.',
    tags: ['stem', 'tamil', 'tag]]>edge'],
    points: 2,
  },
  {
    id: 'q_stem_2',
    name: 'Multi-select Java Generics',
    text: 'Select all valid declarations for `Map<String, List<Integer>>` with cost $5 to $10 and `x < y`.',
    options: [
      'Map<String, List<Integer>> m1;',
      'arr[mat[i][j]]>0',
      'Map<String, List<Integer>> m2 = new HashMap<>();',
      'Invalid syntax ]]>',
    ],
    correctIndices: [0, 2],
    explanation: 'Options A and C are valid Java declarations (`Map<String, List<Integer>>`).',
    tags: 'java,multi-select',
    points: 4,
  },
];

function assertNoBomAndLine1Decl(bytes: Uint8Array, label: string): string {
  assert.ok(
    !(bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf),
    `${label} must not contain a UTF-8 BOM`,
  );
  const text = strFromU8(bytes);
  assert.equal(text.startsWith('\uFEFF'), false, `${label} must not start with U+FEFF`);
  const firstLine = text.split(/\r?\n/, 1)[0];
  assert.equal(
    firstLine,
    '<?xml version="1.0" encoding="UTF-8"?>',
    `${label} must have UTF-8 XML declaration strictly on line 1`,
  );
  return text;
}

describe('LMS exporters (XHTML, ZIP-store, Moodle XML, QTI 1.2, Gradebook CSV)', () => {
  it('guards prose currency from inline math wrapping while preserving real math', () => {
    assert.equal(isLikelyInlineMath('$5 to $'), false);
    assert.equal(isLikelyInlineMath('$5-$'), false);
    assert.equal(isLikelyInlineMath('$10 and $'), false);
    assert.equal(isLikelyInlineMath('$x^2 < y$'), true);
    assert.equal(isLikelyInlineMath('$x$'), true);

    const rendered = richTextToXhtml('This costs $5 to $10, not $5-$10, while $x^2 < y$ holds.');
    assert.ok(rendered.includes('costs $5 to $10'));
    assert.ok(rendered.includes('$5-$10'));
    assert.equal(rendered.includes('\\(5 to'), false);
    assert.equal(rendered.includes('\\(5-'), false);
    assert.ok(rendered.includes('\\(x^2 &lt; y\\)'));
  });

  it('builds a valid UTF-8 CRC-32 STORE ZIP with PKZIP headers and UTF-8 flag', () => {
    const payload = new TextEncoder().encode('தமிழ் வினா content');
    const zipBytes = buildZipStore([{ name: 'தமிழ்.txt', data: payload }]);
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);

    // Local file header checks
    assert.equal(view.getUint32(0, true), 0x04034b50);
    assert.equal(view.getUint16(6, true), 0x0800); // UTF-8 filename flag
    assert.equal(view.getUint16(8, true), 0); // STORE method
    assert.equal(view.getUint32(14, true), crc32(payload));
    assert.equal(view.getUint32(18, true), payload.byteLength);
    assert.equal(view.getUint32(22, true), payload.byteLength);

    // Round-trip through fflate unzipSync
    const files = unzipSync(zipBytes);
    assert.deepEqual(files['தமிழ்.txt'], payload);

    // Verify central directory and EOCD signatures exist
    let hasCentral = false;
    let hasEocd = false;
    for (let i = 0; i <= zipBytes.byteLength - 4; i++) {
      const sig = view.getUint32(i, true);
      if (sig === 0x02014b50) hasCentral = true;
      if (sig === 0x06054b50) hasEocd = true;
    }
    assert.equal(hasCentral, true);
    assert.equal(hasEocd, true);
  });

  it('exports strict well-formed Moodle XML for STEM torture-test fixture', () => {
    const xml = buildMoodleXml(STEM_TORTURE_QUESTIONS);
    const bytes = new TextEncoder().encode(xml);
    assertNoBomAndLine1Decl(bytes, 'moodle.xml');

    const validation = XMLValidator.validate(xml, { allowBooleanAttributes: false });
    assert.equal(validation, true, `Moodle XML must be strictly well-formed: ${JSON.stringify(validation)}`);

    const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false });
    const parsed = parser.parse(xml) as {
      quiz: {
        question: Array<{
          '@_type': string;
          single: string;
          questiontext: { text: string };
          name: { text: string };
          answer: Array<{ '@_fraction': string; text: string }>;
          tags?: { tag: Array<{ text: string }> };
        }>;
      };
    };

    assert.equal(parsed.quiz.question.length, 2);

    const [q1, q2] = parsed.quiz.question;
    assert.equal(q1['@_type'], 'multichoice');
    assert.equal(q1.single, 'true');
    assert.equal(q1.answer[1]['@_fraction'], '100');
    assert.equal(q1.answer[0]['@_fraction'], '0');
    assert.ok(q1.questiontext.text.includes('தமிழ் வினா'));
    assert.ok(q1.questiontext.text.includes('costs $5 to $10'));
    assert.equal(q1.questiontext.text.includes('\\(5 to'), false);
    assert.ok(q1.questiontext.text.includes('<code>#include &lt;stdio.h&gt;</code>'));
    assert.ok(q1.questiontext.text.includes('<pre><code class="language-cpp">'));
    assert.ok(q1.questiontext.text.includes('\\(x^2 &lt; y\\)'));
    assert.ok(q1.questiontext.text.includes('\\[\\frac{a}{b}\\]'));
    assert.equal(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(xml), false, 'Illegal XML 1.0 control chars must be stripped');
    assert.ok(xml.includes(']]]]><![CDATA[>'), 'Raw ]]> in name/tags must be split across CDATA boundaries');

    assert.equal(q2.single, 'false');
    assert.equal(q2.answer[0]['@_fraction'], '50');
    assert.equal(q2.answer[2]['@_fraction'], '50');
    assert.equal(q2.answer[1]['@_fraction'], '-50');
    assert.equal(q2.answer[3]['@_fraction'], '-50');
  });

  it('exports Canvas/Brightspace QTI 1.2 zip with empty <organizations/> and strict XML', () => {
    const zipBytes = buildQti12Zip({
      id: 'battle_stem_01',
      title: 'STEM & தமிழ் Assessment',
      questions: STEM_TORTURE_QUESTIONS,
    });

    const files = unzipSync(zipBytes);
    assert.ok(files['imsmanifest.xml'], 'Missing imsmanifest.xml');
    assert.ok(files['assessment.xml'], 'Missing assessment.xml');

    const manifestXml = assertNoBomAndLine1Decl(files['imsmanifest.xml'], 'imsmanifest.xml');
    const assessmentXml = assertNoBomAndLine1Decl(files['assessment.xml'], 'assessment.xml');

    assert.equal(XMLValidator.validate(manifestXml), true);
    assert.equal(XMLValidator.validate(assessmentXml), true);
    assert.ok(manifestXml.includes('<organizations/>'), 'imsmanifest.xml must contain empty <organizations/>');
    assert.ok(manifestXml.includes('type="imsqti_xmlv1p2"'));
    assert.ok(manifestXml.includes('href="assessment.xml"'));

    assert.ok(assessmentXml.includes('rcardinality="Single"'));
    assert.ok(assessmentXml.includes('rcardinality="Multiple"'));
    assert.ok(assessmentXml.includes('<outcomes>'));
    assert.ok(assessmentXml.includes('<respcondition'));
    assert.ok(assessmentXml.includes('<itemfeedback'));
    assert.ok(assessmentXml.includes('தமிழ் வினா'));
    assert.ok(assessmentXml.includes('costs $5 to $10'));
    assert.equal(assessmentXml.includes('\\(5 to'), false);
    assert.equal(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(assessmentXml), false);

    const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false });
    const parsed = parser.parse(assessmentXml) as {
      questestinterop: {
        assessment: {
          section: {
            item: Array<{
              presentation: {
                response_lid: { '@_rcardinality': string };
              };
            }>;
          };
        };
      };
    };
    const items = parsed.questestinterop.assessment.section.item;
    assert.equal(items.length, 2);
    assert.equal(items[0].presentation.response_lid['@_rcardinality'], 'Single');
    assert.equal(items[1].presentation.response_lid['@_rcardinality'], 'Multiple');
  });

  it('neutralizes CSV formulas, preserves Tamil Unicode, and masks PII when de-identified', () => {
    assert.equal(formatCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
    assert.equal(formatCsvCell('+1+2'), "'+1+2");
    assert.equal(formatCsvCell('-cmd'), "'-cmd");
    assert.equal(formatCsvCell('@evil'), "'@evil");
    assert.equal(formatCsvCell('\t=1'), "'\t=1");
    assert.equal(formatCsvCell('\r=1'), `"\'\r=1"`);

    const rows: ExportSubmissionRow[] = [
      {
        gladiatorId: 'uid_alice_secret',
        gladiatorName: '=Alice, "தமிழ்"',
        email: 'alice@college.edu',
        score: 950,
        rank: 1,
        correctCount: 2,
        answeredCount: 2,
        totalQuestions: 2,
        status: 'finished',
      },
      {
        gladiatorId: 'uid_bob_secret',
        gladiatorName: '@Bob',
        email: 'bob@college.edu',
        score: 400,
        rank: 2,
        correctCount: 1,
        answeredCount: 2,
        totalQuestions: 2,
        status: 'finished',
      },
    ];

    const standardCsv = buildGradebookCsv(rows);
    assert.ok(standardCsv.includes('\r\n'), 'Must use RFC 4180 CRLF line endings');
    assert.ok(standardCsv.includes(`"'=Alice, ""தமிழ்"""`));
    assert.ok(standardCsv.includes("'@Bob"));
    assert.ok(standardCsv.includes('alice@college.edu'));

    const anonCsv = buildGradebookCsv(rows, { deidentified: true });
    assert.ok(anonCsv.includes('Gladiator-01'));
    assert.ok(anonCsv.includes('Gladiator-02'));
    assert.ok(anonCsv.includes('anon-01'));
    assert.equal(anonCsv.includes('uid_alice_secret'), false);
    assert.equal(anonCsv.includes('alice@college.edu'), false);
    assert.equal(anonCsv.includes('Bob'), false);
  });
});

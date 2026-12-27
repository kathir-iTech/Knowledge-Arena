import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyFile,
  chunkImageDataUris,
  cleanExtractedPageText,
  compactFullDocumentPages,
  formatCharCount,
  getPdfJs,
  prepareDocuments,
  reconstructPageTextWithLayout,
  PROGRESS_THROTTLE_MS,
  resetPdfJsCacheForTest,
  type PrepareProgressEvent,
} from '@/lib/prepare-documents';

test('getPdfJs clears cached rejection so subsequent retry attempts succeed', async () => {
  resetPdfJsCacheForTest();
  let calls = 0;
  const fakeMod = {
    getDocument: () => ({
      promise: Promise.resolve({ numPages: 1, getPage: async () => { throw new Error('unused'); } }),
      destroy: async () => {},
    }),
    GlobalWorkerOptions: { workerSrc: '' },
  };

  try {
    await assert.rejects(
      getPdfJs(async () => {
        calls++;
        throw new Error('ChunkLoadError: Loading chunk failed');
      }),
      /ChunkLoadError/
    );
    assert.equal(calls, 1);

    const recovered = await getPdfJs(async () => {
      calls++;
      return fakeMod;
    });
    assert.equal(recovered, fakeMod);
    assert.equal(calls, 2);

    const cached = await getPdfJs(async () => {
      calls++;
      return fakeMod;
    });
    assert.equal(cached, fakeMod);
    assert.equal(calls, 2);
  } finally {
    resetPdfJsCacheForTest();
  }
});

test('classifyFile, chunkImageDataUris, and prepareDocuments handle txt and oversized image splits', async () => {
  const txt = new File(['Hello **Quorena**'], 'notes.txt', { type: 'text/plain' });
  const md = new File(['# Heading\nBody'], 'guide.md', { type: 'text/markdown' });
  const pdf = new File(['%PDF-1.4'], 'slides.pdf', { type: 'application/pdf' });
  const unknown = new File(['bin'], 'archive.bin', { type: 'application/octet-stream' });

  assert.equal(classifyFile(txt), 'txt');
  assert.equal(classifyFile(md), 'md');
  assert.equal(classifyFile(pdf), 'pdf');
  assert.equal(classifyFile(unknown), null);

  const chunks = chunkImageDataUris(['a'.repeat(400_000), 'b'.repeat(400_000), 'c'.repeat(100_000)]);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]?.length, 1);
  assert.equal(chunks[1]?.length, 2);

  const docs = await prepareDocuments([txt, unknown], () => {});
  assert.equal(docs.length, 1);
  assert.equal(docs[0]?.kind, 'txt');
  assert.equal(docs[0]?.text, 'Hello **Quorena**');
});

test('cleanExtractedPageText collapses TOC dot-leaders and repeated separators cleanly', () => {
  const dirty = '1.1 Stack ADT . . . . . . . . . . 17   1.2 Queue ADT ........ 24   ____   ------';
  const cleaned = cleanExtractedPageText(dirty);
  assert.equal(cleaned, '1.1 Stack ADT 17 1.2 Queue ADT 24');
});

test('compactFullDocumentPages strips repeated headers and keeps start-to-end coverage', () => {
  const header = 'PSG iTech 25CS301 Study Guide ';
  const topics = ['Arrays', 'Lists', 'Stacks', 'Queues', 'Trees', 'AVL', 'Heaps', 'Hashing', 'Graphs', 'BFS', 'DFS', 'Sorting', 'Search', 'Recurrence', 'BigO', 'ADT', 'Sparse', 'Poly', 'Deque', 'MST'];
  const pages = topics.map((t, i) => `${header}${t} chapter ${'x'.repeat(200)} EndPage${i + 1}`);
  const result = compactFullDocumentPages(pages, 1500);
  assert.equal(result.compacted, true);
  assert.ok(result.text.includes('Arrays chapter'), 'should keep opening chapter');
  assert.ok(result.text.includes('MST chapter'), 'should keep final chapter');
  assert.ok(!result.text.includes('PSG iTech 25CS301 Study Guide'), 'should strip repeated running header');
  assert.ok(result.text.length <= 1500);
});

test('formatCharCount formats extracted character totals cleanly', () => {
  assert.equal(formatCharCount(0), '0 chars');
  assert.equal(formatCharCount(950), '950 chars');
  assert.equal(formatCharCount(12_400), '12.4k chars');
  assert.equal(formatCharCount(182_600), '183k chars');
  assert.equal(formatCharCount(1_250_000), '1.3M chars');
});

test('prepareDocuments emits real time-throttled PDF progress instead of 10-page steps', async () => {
  const totalPages = 15;
  let clock = 1000;
  const fakePdfJs = {
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: totalPages,
        getPage: async (n: number) => ({
          getViewport: () => ({ width: 600, height: 800 }),
          getTextContent: async () => {
            // Advance fake clock 45ms per page so emissions happen on elapsed time (~every 2 pages), not % 10.
            clock += 45;
            return { items: [{ str: `Page ${n} substantive lecture content about polymorphism and interfaces.` }] };
          },
          render: () => ({ promise: Promise.resolve() }),
        }),
      }),
      destroy: async () => {},
    }),
    GlobalWorkerOptions: { workerSrc: '' },
  };

  const events: PrepareProgressEvent[] = [];
  const messages: string[] = [];
  const pdfFile = new File(['%PDF-1.4 fake'], 'oops.pdf', { type: 'application/pdf' });

  const docs = await prepareDocuments(
    [pdfFile],
    (msg) => messages.push(msg),
    (evt) => events.push(evt),
    { pdfJs: fakePdfJs, now: () => clock }
  );

  assert.equal(docs.length, 1);
  assert.equal(docs[0]?.pageCount, totalPages);

  const readingEvents = events.filter((e) => e.phase === 'reading');
  const pagesEmitted = [...new Set(readingEvents.map((e) => e.page))];
  assert.equal(pagesEmitted[0], 1);
  assert.equal(pagesEmitted[pagesEmitted.length - 1], totalPages);
  // Must emit non-multiples-of-10 intermediate pages driven by PROGRESS_THROTTLE_MS.
  assert.ok(
    pagesEmitted.some((p) => p !== undefined && p !== 1 && p !== totalPages && p % 10 !== 0),
    `expected smooth elapsed-time pages beyond % 10, got ${JSON.stringify(pagesEmitted)}`
  );
  assert.ok(PROGRESS_THROTTLE_MS >= 50 && PROGRESS_THROTTLE_MS <= 150);

  const doneEvent = events.find((e) => e.phase === 'done');
  assert.ok(doneEvent);
  assert.equal(doneEvent.page, totalPages);
  assert.equal(doneEvent.totalPages, totalPages);
  assert.equal(doneEvent.percent, 100);
  assert.equal(doneEvent.charsExtracted, docs[0]?.text.length);
  assert.ok(messages.some((m) => m.includes('Reading page')));
});

test('prepareDocuments budgets combined character count across multiple uploaded text files when explicitly requested', async () => {
  const f1 = new File(['A'.repeat(2000)], 'part1.txt', { type: 'text/plain' });
  const f2 = new File(['B'.repeat(2000)], 'part2.txt', { type: 'text/plain' });
  const docs = await prepareDocuments([f1, f2], () => {}, undefined, { maxTotalChars: 2500 });
  const totalLen = docs.reduce((sum, d) => sum + d.text.length, 0);
  assert.ok(totalLen <= 2500, `expected combined <= 2500 chars, got ${totalLen}`);
  assert.equal(docs.some((d) => d.truncated), true);
});

test('prepareDocuments removes default 450k truncation cap and attaches chunking warning metadata', async () => {
  const largeText = 'Algorithm complexity notes. '.repeat(20_000); // ~560k chars
  assert.ok(largeText.length > 450_000);
  const file = new File([largeText], 'textbook.txt', { type: 'text/plain' });
  const docs = await prepareDocuments([file], () => {});
  assert.equal(docs.length, 1);
  assert.equal(docs[0]?.text.length, largeText.length);
  assert.equal(docs[0]?.truncated, false);
  assert.ok((docs[0]?.chunkCount ?? 0) > 30);
  assert.match(docs[0]?.chunkWarning ?? '', /without truncation/i);
});

test('reconstructPageTextWithLayout preserves line breaks (hasEOL) and coordinate-based code indentation', () => {
  const items = [
    { str: 'def compute(x):', hasEOL: true, transform: [10, 0, 0, 10, 50, 700], width: 75, height: 10 },
    { str: 'if x > 0:', hasEOL: true, transform: [10, 0, 0, 10, 70, 686], width: 45, height: 10 },
    { str: 'return x * 2', hasEOL: true, transform: [10, 0, 0, 10, 90, 672], width: 60, height: 10 },
    { str: 'return 0', hasEOL: false, transform: [10, 0, 0, 10, 70, 658], width: 40, height: 10 },
  ];
  const reconstructed = cleanExtractedPageText(reconstructPageTextWithLayout(items));
  const lines = reconstructed.split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[0], 'def compute(x):');
  assert.match(lines[1], /^\s{2,}if x > 0:$/);
  assert.match(lines[2], /^\s{4,}return x \* 2$/);
  const indent1 = lines[1].match(/^\s*/)?.[0].length ?? 0;
  const indent2 = lines[2].match(/^\s*/)?.[0].length ?? 0;
  const indent3 = lines[3].match(/^\s*/)?.[0].length ?? 0;
  assert.ok(indent2 > indent1 && indent1 > 0, `expected nested indentation, got ${indent1}/${indent2}`);
  assert.equal(indent3, indent1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyFile,
  chunkImageDataUris,
  cleanExtractedPageText,
  compactFullDocumentPages,
  getPdfJs,
  prepareDocuments,
  resetPdfJsCacheForTest,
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

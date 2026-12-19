import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyFile,
  chunkImageDataUris,
  cleanExtractedPageText,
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

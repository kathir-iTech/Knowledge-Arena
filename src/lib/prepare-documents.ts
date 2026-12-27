'use client';

/**
 * Client-side document preparation for the AI PDF Forge.
 *
 * Replaces the previous flow where the browser base64-encoded the raw
 * file and sent it whole to the server via a Next server action. Raw
 * multi-megabyte files become +33% larger as base64, pushing the Function
 * request body past Vercel's hard 4.5 MB ceiling (413
 * FUNCTION_PAYLOAD_TOO_LARGE) — the generic "unexpected response" the
 * Commander saw in the UI.
 *
 * Here we extract text (PDF/DOCX/TXT/MD) in the browser and, for
 * scanned/blank PDF pages, render them to a compressed JPEG for the
 * existing Gemini vision path. Only this small derived payload crosses
 * the wire, keeping the request well under the limit.
 */
import { unzipSync } from 'fflate';

// pdfjs-dist worker asset, served statically from /public. The `?url`
// import form does not work for `.mjs` sources (webpack parses them as
// modules and exposes no default export), so we pin it to a public URL
// that the browser fetches to spawn its worker.
const PDF_WORKER_SRC = '/pdfjs/pdf.worker.min.js';

export type DocumentKind = 'pdf' | 'docx' | 'txt' | 'md' | 'image';

export interface PreparedDocument {
  name: string;
  kind: DocumentKind;
  text: string;
  imageDataUris: string[];
  /**
   * Set on non-primary sibling entries produced by `prepareDocuments`: names
   * the real document its image chunk belongs to, so the server can reassemble
   * it. See `splitForTransport` below.
   */
  transportImageRef?: string;
  pageCount: number;
  truncated: boolean;
  truncatedNote?: string;
  chunkCount?: number;
  chunkWarning?: string;
}

export type ProgressCallback = (msg: string) => void;

export interface PrepareProgressEvent {
  fileName: string;
  fileIndex: number;
  totalFiles: number;
  phase: 'reading' | 'scanned' | 'preparing' | 'skipped' | 'done';
  message: string;
  page?: number;
  totalPages?: number;
  charsExtracted?: number;
  scannedPages?: number;
  percent?: number;
}

export type ProgressEventCallback = (event: PrepareProgressEvent) => void;

export interface PrepareDocumentsOptions {
  pdfJs?: PdfJsModule;
  now?: () => number;
  maxTotalChars?: number;
}

/** Minimum interval between intermediate page progress emissions (real elapsed time). */
export const PROGRESS_THROTTLE_MS = 80;

/** Formats extracted character counts cleanly for progress displays. */
export function formatCharCount(chars: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(chars) ? chars : 0));
  if (safe < 1000) return `${safe} chars`;
  if (safe < 1_000_000) {
    const k = safe / 1000;
    return `${safe >= 100_000 ? Math.round(k) : Number(k.toFixed(1))}k chars`;
  }
  return `${Number((safe / 1_000_000).toFixed(1))}M chars`;
}

export class PrepareError extends Error {
  constructor(code: string, message: string) {
    super(message);
    this.name = code;
    this.code = code;
  }
  code: string;
}

interface PdfJsModule {
  getDocument(source: Record<string, unknown>): { promise: Promise<PdfDocument>; destroy(): Promise<void> };
  GlobalWorkerOptions: { workerSrc: string };
}
interface PdfPageViewport {
  width: number;
  height: number;
}
interface PdfTextItem {
  str?: string;
  hasEOL?: boolean;
  transform?: number[];
  width?: number;
  height?: number;
}
interface PdfTextContent {
  items: PdfTextItem[];
}
interface PdfPage {
  getViewport(opts: { scale: number }): PdfPageViewport;
  getTextContent(): Promise<PdfTextContent>;
  render(opts: { canvasContext: CanvasRenderingContext2D; viewport: PdfPageViewport }): { promise: Promise<unknown> };
}
interface PdfDocument {
  numPages: number;
  getPage(n: number): Promise<PdfPage>;
}

const MAX_TEXT_PAGES = 1000;
const RECOMMENDED_CHUNK_CHARS = 16000;
const LARGE_DOC_WARN_CHARS = 450000;
const MAX_SCANNED_PAGE_IMAGES = 6;
const SCAN_TEXT_THRESHOLD = 20;
const RENDER_LONG_SIDE = 1600;
const IMAGE_LONG_SIDE = 1600;
const JPEG_QUALITY = 0.7;
const MAX_TOTAL_IMAGES = 24;
// The React Flight action transport rejects a single array whose element
// bytes exceed ~1e6 (the "Maximum array nesting exceeded" guard that also
// hardens CVE-2025-55182). Split images into separate sibling document
// entries (each with its own sub-1MB array), mirroring the img_0..N
// part-split on the job layer.
const IMAGE_CHUNK_BUDGET_BYTES = 700000;

let pdfjsPromise: Promise<PdfJsModule> | null = null;

/**
 * Lazily loads `pdfjs-dist` and configures its worker URL. Clears the cached
 * promise on failure so clicking Retry after reconnecting can recover cleanly.
 */
export async function getPdfJs(
  importer: () => Promise<PdfJsModule> = () => import('pdfjs-dist') as unknown as Promise<PdfJsModule>
): Promise<PdfJsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const mod = await importer();
      if (typeof window !== 'undefined') {
        mod.GlobalWorkerOptions.workerSrc = PDF_WORKER_SRC;
      }
      return mod;
    })().catch((err) => {
      pdfjsPromise = null;
      throw err;
    });
  }
  return pdfjsPromise;
}

export function resetPdfJsCacheForTest(): void {
  pdfjsPromise = null;
}

export function classifyFile(file: File): DocumentKind | null {
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf') || file.type === 'application/pdf') return 'pdf';
  if (name.endsWith('.docx') || file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (name.endsWith('.txt') || file.type === 'text/plain') return 'txt';
  if (name.endsWith('.md') || file.type === 'text/markdown') return 'md';
  if (/\.(png|jpg|jpeg|gif|webp)$/.test(name) || file.type.startsWith('image/')) return 'image';
  return null;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/g, ' ');
}

/** Extracts the readable body text from a DOCX `word/document.xml`. */
function docxXmlToText(xml: string): string {
  const paragraphs = xml.split(/<\/w:p>/);
  const lines: string[] = [];
  for (const para of paragraphs) {
    const runs = Array.from(para.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g), (m) => m[1]);
    const line = runs.map((t) => decodeXmlEntities(t).replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ');
    if (line) lines.push(line);
  }
  return lines.join('\n');
}

async function readAsArrayBuffer(file: File): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer());
}

async function readAsDataUri(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new PrepareError('CLIENT_EXTRACT', `Unable to read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

function sliceTextByChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

/**
 * Collapses Table-of-Contents dot-leaders (`....`, `. . . .`) and long rule
 * lines extracted from textbooks while preserving newlines and leading
 * code indentation on each line.
 */
export function cleanExtractedPageText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      const leadingMatch = line.match(/^[ \t]*/);
      const leading = leadingMatch ? leadingMatch[0] : '';
      const body = line
        .slice(leading.length)
        .replace(/(?:\.\s*){4,}/g, ' ')
        .replace(/_{4,}|-{6,}/g, ' ')
        .replace(/[ \t]{2,}/g, ' ')
        .trimEnd();
      return body ? `${leading}${body}` : '';
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Reconstructs page text from pdfjs `getTextContent().items` preserving line
 * breaks (`hasEOL` / `transform[5]`) and coordinate-based leading code
 * indentation (`transform[4]`).
 */
export function reconstructPageTextWithLayout(items: PdfTextItem[]): string {
  if (!Array.isArray(items) || items.length === 0) return '';

  const hasCoords = items.some(
    (item) =>
      Array.isArray(item.transform) &&
      item.transform.length >= 6 &&
      Number.isFinite(item.transform[4]) &&
      Number.isFinite(item.transform[5])
  );

  // Fast fallback when callers/tests supply plain `{ str, hasEOL? }` items without coordinates.
  if (!hasCoords) {
    const lines: string[] = [];
    let current = '';
    for (const item of items) {
      const str = item.str ?? '';
      if (str.length > 0) {
        if (current.length > 0 && !/\s$/.test(current) && !/^\s/.test(str)) {
          current += ' ';
        }
        current += str;
      }
      if (item.hasEOL) {
        if (current.trim().length > 0) lines.push(current.trimEnd());
        current = '';
      }
    }
    if (current.trim().length > 0) lines.push(current.trimEnd());
    return lines.join('\n');
  }

  type LineItem = { str: string; x: number; y: number; width: number; height: number; hasEOL: boolean };
  const lines: LineItem[][] = [];
  let currentLine: LineItem[] = [];
  let prevY: number | null = null;
  let prevHeight = 10;

  // Estimate monospace/average char width across the page for indentation scaling.
  const charWidths: number[] = [];
  for (const item of items) {
    const strLen = (item.str ?? '').trim().length;
    if (strLen > 0 && typeof item.width === 'number' && item.width > 0) {
      const cw = item.width / strLen;
      if (cw >= 2 && cw <= 14) charWidths.push(cw);
    }
  }
  const avgCharWidth =
    charWidths.length > 0
      ? Math.max(3, Math.min(10, charWidths.sort((a, b) => a - b)[Math.floor(charWidths.length / 2)]))
      : 5.2;

  for (const item of items) {
    const rawStr = item.str ?? '';
    const hasTransform =
      Array.isArray(item.transform) &&
      item.transform.length >= 6 &&
      Number.isFinite(item.transform[4]) &&
      Number.isFinite(item.transform[5]);
    const x: number = hasTransform ? item.transform![4] : 0;
    const y: number = hasTransform ? item.transform![5] : (prevY ?? 0);
    const height =
      typeof item.height === 'number' && item.height > 0
        ? item.height
        : hasTransform
          ? Math.max(Math.abs(item.transform![3] || 0), Math.abs(item.transform![0] || 0), 10)
          : prevHeight;
    const width = typeof item.width === 'number' && item.width > 0 ? item.width : rawStr.length * avgCharWidth;

    const yDelta = prevY !== null ? Math.abs(y - prevY) : 0;
    const lineBreakThreshold = Math.max(2, Math.min(prevHeight, height) * 0.45);
    if (currentLine.length > 0 && prevY !== null && yDelta > lineBreakThreshold) {
      lines.push(currentLine);
      currentLine = [];
    }

    if (rawStr.length > 0) {
      currentLine.push({ str: rawStr, x, y, width, height, hasEOL: Boolean(item.hasEOL) });
      prevY = y;
      prevHeight = height;
    }

    if (item.hasEOL && currentLine.length > 0) {
      lines.push(currentLine);
      currentLine = [];
      prevY = null;
    }
  }
  if (currentLine.length > 0) lines.push(currentLine);

  const nonEmptyLines = lines.filter((line) => line.some((it) => it.str.trim().length > 0));
  if (nonEmptyLines.length === 0) return '';

  // Compute left baseline margin across all non-empty lines.
  const firstXs = nonEmptyLines.map((line) => {
    const sorted = [...line].sort((a, b) => a.x - b.x);
    return sorted[0].x;
  });
  const minX = Math.min(...firstXs);

  const rendered: string[] = [];
  for (const line of nonEmptyLines) {
    const sorted = [...line].sort((a, b) => a.x - b.x);
    const firstX = sorted[0].x;
    const indentSpaces = Math.min(24, Math.max(0, Math.round((firstX - minX) / avgCharWidth)));
    let out = indentSpaces >= 2 ? ' '.repeat(indentSpaces) : '';

    for (let i = 0; i < sorted.length; i++) {
      const part = sorted[i];
      if (i > 0) {
        const prev = sorted[i - 1];
        const gap = part.x - (prev.x + prev.width);
        if (gap > avgCharWidth * 0.25 && !/\s$/.test(out) && !/^\s/.test(part.str)) {
          out += ' ';
        }
      }
      out += part.str;
    }

    rendered.push(out.trimEnd());
  }

  return rendered.join('\n');
}

function buildChunkMetadata(textLength: number): { chunkCount: number; chunkWarning?: string } {
  const chunkCount = Math.max(1, Math.ceil(textLength / RECOMMENDED_CHUNK_CHARS));
  if (textLength > LARGE_DOC_WARN_CHARS) {
    return {
      chunkCount,
      chunkWarning: `Large document (${formatCharCount(textLength)}) preserved without truncation; scheduled across ${chunkCount} chunk(s).`,
    };
  }
  return { chunkCount };
}

/**
 * Compacts a list of extracted PDF pages to fit within `maxChars` while
 * preserving balanced coverage from the first chapter through the final page
 * (instead of truncating at page 100 or page 10).
 */
export function compactFullDocumentPages(pages: string[], maxChars: number): { text: string; compacted: boolean; sampledPages: number } {
  const nonEmpty = pages.map((p) => p.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return { text: '', compacted: false, sampledPages: 0 };

  // Strip exact repeated running headers/footers (shared leading/trailing word prefixes appearing on >= 40% of pages).
  let cleanedPages = nonEmpty;
  if (nonEmpty.length >= 6) {
    const threshold = Math.max(4, Math.floor(nonEmpty.length * 0.4));
    const headCounts = new Map<string, number>();
    const tailCounts = new Map<string, number>();
    for (const p of nonEmpty) {
      const words = p.split(/\s+/);
      for (const n of [3, 4, 5, 6, 8]) {
        if (words.length > n) {
          const head = words.slice(0, n).join(' ');
          if (head.length >= 12) headCounts.set(head, (headCounts.get(head) || 0) + 1);
          const tail = words.slice(-n).join(' ');
          if (tail.length >= 12) tailCounts.set(tail, (tailCounts.get(tail) || 0) + 1);
        }
      }
    }
    const noisyHeads = [...headCounts.entries()]
      .filter(([, c]) => c >= threshold)
      .map(([s]) => s)
      .sort((a, b) => b.length - a.length);
    const noisyTails = [...tailCounts.entries()]
      .filter(([, c]) => c >= threshold)
      .map(([s]) => s)
      .sort((a, b) => b.length - a.length);

    if (noisyHeads.length > 0 || noisyTails.length > 0) {
      cleanedPages = nonEmpty.map((p) => {
        let out = p;
        for (const h of noisyHeads) {
          if (out.startsWith(h)) { out = out.slice(h.length).trim(); break; }
        }
        for (const t of noisyTails) {
          if (out.endsWith(t)) { out = out.slice(0, -t.length).trim(); break; }
        }
        return out;
      }).filter(Boolean);
    }
  }

  const joined = cleanedPages.join('\n\n');
  if (joined.length <= maxChars) {
    return { text: joined, compacted: false, sampledPages: cleanedPages.length };
  }

  // Spread budget evenly across the entire document so early, middle, and late units are all covered.
  const perPageBudget = Math.max(120, Math.floor((maxChars - cleanedPages.length * 2) / cleanedPages.length));
  if (perPageBudget >= 350) {
    const trimmed = cleanedPages.map((p) => (p.length > perPageBudget ? p.slice(0, perPageBudget).trim() : p));
    const result = sliceTextByChars(trimmed.join('\n\n'), maxChars);
    return { text: result, compacted: true, sampledPages: cleanedPages.length };
  }

  // Extremely large document: select evenly spaced pages across the entire range.
  const avgLen = Math.min(2000, Math.max(400, Math.floor(joined.length / cleanedPages.length)));
  const targetCount = Math.max(1, Math.min(cleanedPages.length, Math.floor(maxChars / (avgLen + 2))));
  const selected: string[] = [];
  for (let i = 0; i < targetCount; i++) {
    const idx = Math.min(cleanedPages.length - 1, Math.floor((i * (cleanedPages.length - 1)) / Math.max(1, targetCount - 1)));
    const p = cleanedPages[idx];
    selected.push(p.length > avgLen ? p.slice(0, avgLen).trim() : p);
  }
  return { text: sliceTextByChars(selected.join('\n\n'), maxChars), compacted: true, sampledPages: targetCount };
}

async function renderScannedPage(page: PdfPage, pageNumber: number): Promise<string> {
  try {
    const base = page.getViewport({ scale: 1 });
    const longest = Math.max(base.width, base.height);
    if (!Number.isFinite(longest) || longest <= 0) return '';
    const scale = RENDER_LONG_SIDE / longest;
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return '';

    // Pass the real pdfjs viewport object (not a width/height copy): the
    // renderer reads its transform matrix to place the page.
    await page.render({ canvasContext: context, viewport }).promise;
    return canvas.toDataURL('image/jpeg', JPEG_QUALITY);
  } catch (e) {
    console.warn('[prepare] scanned page render failed', pageNumber, e);
    return '';
  }
}

async function extractPdfFile(
  file: File,
  onProgress: ProgressCallback,
  remainingImageSlots: number,
  onProgressEvent?: ProgressEventCallback,
  meta?: { fileIndex: number; totalFiles: number; maxChars?: number; pdfJs?: PdfJsModule; now?: () => number }
): Promise<PreparedDocument> {
  const fileIndex = meta?.fileIndex ?? 0;
  const totalFiles = meta?.totalFiles ?? 1;
  const charBudget = meta?.maxChars !== undefined ? Math.max(1000, meta.maxChars) : Infinity;
  const nowFn = meta?.now ?? Date.now;

  let pdfjs: PdfJsModule;
  try {
    pdfjs = meta?.pdfJs ?? await getPdfJs();
  } catch (err) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new PrepareError(
        'PDF_READER_OFFLINE',
        'You appear to be offline — could not load the PDF reader in this browser.'
      );
    }
    const detail = err instanceof Error ? err.message : '';
    if (/ChunkLoadError|Loading chunk|Failed to fetch dynamically imported module/i.test(detail)) {
      throw new PrepareError(
        'PDF_READER_LOAD_FAILED',
        'Could not load the PDF reader in this browser (network or app update interrupted the download).'
      );
    }
    throw new PrepareError('CLIENT_EXTRACT', 'Could not load the PDF reader in this browser.');
  }

  const data = await readAsArrayBuffer(file);
  const loadingTask = pdfjs.getDocument({ data, isEvalSupported: false, disableFontFace: true });
  let doc: PdfDocument;
  try {
    doc = await loadingTask.promise;
  } catch (e) {
    await loadingTask.destroy().catch(() => {});
    const msg = e instanceof Error ? e.message : String(e);
    const lower = msg.toLowerCase();
    if (lower.includes('encrypt') || lower.includes('password') || lower.includes('permission')) {
      throw new PrepareError('PDF_ENCRYPTED', 'This PDF is encrypted or password-protected.');
    }
    if (lower.includes('invalid') || lower.includes('corrupt') || lower.includes('format')) {
      throw new PrepareError('PDF_CORRUPTED', 'This PDF appears to be invalid or corrupt.');
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new PrepareError(
        'PDF_READER_OFFLINE',
        'You appear to be offline — could not load the PDF reader worker in this browser.'
      );
    }
    throw new PrepareError('CLIENT_EXTRACT', `Unable to read the PDF: ${msg}`);
  }

  const pageCount = doc.numPages || 1;
  const totalPages = Math.min(pageCount, MAX_TEXT_PAGES);
  // Scanned pages are capped per document AND against the shared
  // MAX_TOTAL_IMAGES budget so many scanned PDFs cannot blow the payload.
  const scannedPageCap = Math.max(0, Math.min(MAX_SCANNED_PAGE_IMAGES, remainingImageSlots));
  const textByPage: string[] = [];
  const imageDataUris: string[] = [];
  let scannedTruncated = false;
  let charsExtracted = 0;
  let scannedPages = 0;
  let lastEmitAt = nowFn();

  const initialMsg = totalPages > 1 ? `Reading page 1 of ${totalPages}...` : `Reading ${file.name}...`;
  onProgress(initialMsg);
  onProgressEvent?.({
    fileName: file.name,
    fileIndex,
    totalFiles,
    phase: 'reading',
    message: initialMsg,
    page: 1,
    totalPages,
    charsExtracted: 0,
    scannedPages: 0,
    percent: 0,
  });

  for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
    const page = await doc.getPage(pageNumber);
    let pageText = '';
    try {
      const textContent = await page.getTextContent();
      pageText = cleanExtractedPageText(reconstructPageTextWithLayout(textContent.items));
    } catch {
      // A page whose text layer fails to read is treated as scanned.
      pageText = '';
    }

    const isScanned = pageText.length < SCAN_TEXT_THRESHOLD;
    if (isScanned) {
      scannedPages++;
      if (imageDataUris.length < scannedPageCap) {
        const scannedMsg = `Analyzing scanned page ${pageNumber} of ${totalPages}...`;
        onProgress(scannedMsg);
        onProgressEvent?.({
          fileName: file.name,
          fileIndex,
          totalFiles,
          phase: 'scanned',
          message: scannedMsg,
          page: pageNumber,
          totalPages,
          charsExtracted,
          scannedPages,
          percent: Math.round((pageNumber / totalPages) * 100),
        });
        const dataUri = await renderScannedPage(page, pageNumber);
        if (dataUri) imageDataUris.push(dataUri);
      } else {
        scannedTruncated = true;
      }
    } else {
      textByPage.push(pageText);
      charsExtracted += pageText.length;
    }

    const now = nowFn();
    const shouldEmit =
      pageNumber === 1 ||
      pageNumber === totalPages ||
      now - lastEmitAt >= PROGRESS_THROTTLE_MS;

    if (shouldEmit) {
      lastEmitAt = now;
      const percent = Math.round((pageNumber / totalPages) * 100);
      const scannedSuffix = scannedPages > 0 ? ` · ${scannedPages} scanned` : '';
      const msg = totalPages > 1
        ? `Reading page ${pageNumber} of ${totalPages} (${formatCharCount(charsExtracted)}${scannedSuffix})`
        : `Reading ${file.name} (${formatCharCount(charsExtracted)}${scannedSuffix})`;
      onProgress(msg);
      onProgressEvent?.({
        fileName: file.name,
        fileIndex,
        totalFiles,
        phase: 'reading',
        message: msg,
        page: pageNumber,
        totalPages,
        charsExtracted,
        scannedPages,
        percent,
      });
      // Yield one macrotask in browsers so throttled progress bars repaint smoothly during huge PDFs.
      if (typeof window !== 'undefined' && pageNumber < totalPages) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  }

  try {
    await loadingTask.destroy();
  } catch {}

  const { text, compacted, sampledPages } = compactFullDocumentPages(textByPage, charBudget);
  const pageCapHit = pageCount > MAX_TEXT_PAGES;
  const anyTruncated = compacted || pageCapHit || scannedTruncated;
  const chunkMeta = buildChunkMetadata(text.length);

  let truncatedNote: string | undefined;
  if (compacted) {
    truncatedNote = `Full document scanned (${pageCount} pages); balanced ${sampledPages} sections (~${Math.round(charBudget / 1000)}k chars) across start to end.`;
  } else if (pageCapHit) {
    truncatedNote = `First ${MAX_TEXT_PAGES} pages of this ${pageCount}-page document were used.`;
  } else if (scannedTruncated) {
    truncatedNote = scannedPageCap > 0
      ? `Only the first ${scannedPageCap} scanned page(s) were analyzed as images.`
      : 'Image slot budget reached across uploaded documents.';
  }

  onProgressEvent?.({
    fileName: file.name,
    fileIndex,
    totalFiles,
    phase: 'done',
    message: `Extracted ${formatCharCount(text.length)} from ${file.name}`,
    page: totalPages,
    totalPages,
    charsExtracted: text.length,
    scannedPages,
    percent: 100,
  });

  return {
    name: file.name,
    kind: 'pdf',
    text,
    imageDataUris,
    pageCount,
    truncated: anyTruncated,
    truncatedNote,
    chunkCount: chunkMeta.chunkCount,
    ...(chunkMeta.chunkWarning ? { chunkWarning: chunkMeta.chunkWarning } : {}),
  };
}

async function extractDocxFile(file: File): Promise<PreparedDocument> {
  const bytes = await readAsArrayBuffer(file);
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes);
  } catch (e) {
    throw new PrepareError('CLIENT_EXTRACT', `Could not unzip ${file.name}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const docEntry = entries['word/document.xml'];
  const text = docEntry ? docxXmlToText(new TextDecoder().decode(docEntry)) : '';
  if (!text.trim()) {
    throw new PrepareError('CLIENT_EXTRACT', `No readable text found in ${file.name}.`);
  }
  return { name: file.name, kind: 'docx', text, imageDataUris: [], pageCount: 1, truncated: false };
}

async function extractTxtOrMd(file: File, kind: 'txt' | 'md'): Promise<PreparedDocument> {
  let text: string;
  try {
    text = await file.text();
  } catch {
    throw new PrepareError('CLIENT_EXTRACT', `Could not read ${file.name}.`);
  }
  return { name: file.name, kind, text, imageDataUris: [], pageCount: 1, truncated: false };
}

const MAX_FALLBACK_IMAGE_BYTES = 1.5 * 1024 * 1024;

/** Re-encodes an uploaded image as a bounded JPEG so it cannot blow the Function payload ceiling. */
async function reencodeImageToJpeg(dataUri: string): Promise<string> {
  if (typeof document === 'undefined') return dataUri;
  try {
    const img = new Image();
    const loaded = new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('decode failed'));
      img.src = dataUri;
    });
    await loaded;
    const longest = Math.max(img.naturalWidth, img.naturalHeight);
    if (longest === 0) {
      throw new Error('empty image dimensions');
    }
    const scale = Math.min(1, IMAGE_LONG_SIDE / longest);
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      if (dataUri.length > MAX_FALLBACK_IMAGE_BYTES) {
        throw new PrepareError('CLIENT_EXTRACT', 'Uploaded image could not be resized within upload limits.');
      }
      return dataUri;
    }
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', JPEG_QUALITY);
  } catch (err) {
    if (err instanceof PrepareError) throw err;
    if (dataUri.length > MAX_FALLBACK_IMAGE_BYTES) {
      throw new PrepareError('CLIENT_EXTRACT', 'Uploaded image could not be decoded or compressed within upload limits.');
    }
    return dataUri;
  }
}

/**
 * Splits a flat image list into transport-safe chunks, each under the Flight
 * action-arg array budget. Base64 data URIs are pure ASCII, so char length
 * equals byte length. An oversized single URI gets its own chunk (a
 * single-element array never trips the fork counter).
 */
export function chunkImageDataUris(uris: string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const uri of uris) {
    if (current.length > 0 && currentBytes + uri.length > IMAGE_CHUNK_BUDGET_BYTES) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(uri);
    currentBytes += uri.length;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Turns a prepared document into one or more transport sibling entries so no
 * single document carries a >1MB image array over the wire. The primary entry
 * keeps the real document's fields plus the first chunk; every later chunk
 * becomes its own `kind: 'image'` entry tagged with `transportImageRef`. The
 * server reassembles these back into the original document.
 */
function splitForTransport(doc: PreparedDocument): PreparedDocument[] {
  const chunks = chunkImageDataUris(doc.imageDataUris);
  if (chunks.length === 0) return [{ ...doc, transportImageRef: undefined }];
  const entries: PreparedDocument[] = [
    { ...doc, imageDataUris: chunks[0], transportImageRef: undefined },
  ];
  for (const c of chunks.slice(1)) {
    entries.push({
      name: doc.name,
      kind: 'image',
      text: '',
      imageDataUris: c,
      transportImageRef: doc.name,
      pageCount: 0,
      truncated: false,
    });
  }
  return entries;
}

export async function prepareDocuments(
  files: File[],
  onProgress: ProgressCallback,
  onProgressEvent?: ProgressEventCallback,
  options?: PrepareDocumentsOptions
): Promise<PreparedDocument[]> {
  const prepared: PreparedDocument[] = [];
  const totalFiles = files.length;
  const explicitMaxTotalChars = options?.maxTotalChars;
  let totalImageCount = 0;
  let totalTextChars = 0;

  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const file = files[fileIndex];
    const kind = classifyFile(file);
    if (!kind) {
      const skippedMsg = `Unsupported file skipped: ${file.name}`;
      onProgress(skippedMsg);
      onProgressEvent?.({
        fileName: file.name,
        fileIndex,
        totalFiles,
        phase: 'skipped',
        message: skippedMsg,
      });
      continue;
    }

    const remainingFiles = Math.max(1, totalFiles - fileIndex);
    const perFileCharBudget =
      explicitMaxTotalChars === undefined
        ? undefined
        : totalFiles === 1
          ? explicitMaxTotalChars
          : Math.max(1000, Math.floor(Math.max(1000, explicitMaxTotalChars - totalTextChars) / remainingFiles));

    switch (kind) {
      case 'pdf': {
        const doc = await extractPdfFile(
          file,
          onProgress,
          MAX_TOTAL_IMAGES - totalImageCount,
          onProgressEvent,
          { fileIndex, totalFiles, maxChars: perFileCharBudget, pdfJs: options?.pdfJs, now: options?.now }
        );
        prepared.push(doc);
        totalTextChars += doc.text.length;
        break;
      }
      case 'docx': {
        const msg = `Reading ${file.name}...`;
        onProgress(msg);
        onProgressEvent?.({ fileName: file.name, fileIndex, totalFiles, phase: 'reading', message: msg });
        const doc = await extractDocxFile(file);
        if (perFileCharBudget !== undefined && doc.text.length > perFileCharBudget) {
          doc.text = sliceTextByChars(doc.text, perFileCharBudget);
          doc.truncated = true;
          doc.truncatedNote = `Trimmed ${file.name} to fit the shared document text budget (~${Math.round(perFileCharBudget / 1000)}k chars).`;
        }
        const chunkMeta = buildChunkMetadata(doc.text.length);
        doc.chunkCount = chunkMeta.chunkCount;
        if (chunkMeta.chunkWarning) doc.chunkWarning = chunkMeta.chunkWarning;
        prepared.push(doc);
        totalTextChars += doc.text.length;
        onProgressEvent?.({
          fileName: file.name,
          fileIndex,
          totalFiles,
          phase: 'done',
          message: `Extracted ${formatCharCount(doc.text.length)} from ${file.name}`,
          charsExtracted: doc.text.length,
          percent: 100,
        });
        break;
      }
      case 'txt':
      case 'md': {
        const msg = `Reading ${file.name}...`;
        onProgress(msg);
        onProgressEvent?.({ fileName: file.name, fileIndex, totalFiles, phase: 'reading', message: msg });
        const doc = await extractTxtOrMd(file, kind);
        if (perFileCharBudget !== undefined && doc.text.length > perFileCharBudget) {
          doc.text = sliceTextByChars(doc.text, perFileCharBudget);
          doc.truncated = true;
          doc.truncatedNote = `Trimmed ${file.name} to fit the shared document text budget (~${Math.round(perFileCharBudget / 1000)}k chars).`;
        }
        const chunkMeta = buildChunkMetadata(doc.text.length);
        doc.chunkCount = chunkMeta.chunkCount;
        if (chunkMeta.chunkWarning) doc.chunkWarning = chunkMeta.chunkWarning;
        prepared.push(doc);
        totalTextChars += doc.text.length;
        onProgressEvent?.({
          fileName: file.name,
          fileIndex,
          totalFiles,
          phase: 'done',
          message: `Extracted ${formatCharCount(doc.text.length)} from ${file.name}`,
          charsExtracted: doc.text.length,
          percent: 100,
        });
        break;
      }
      case 'image': {
        const msg = `Preparing ${file.name}...`;
        onProgress(msg);
        onProgressEvent?.({ fileName: file.name, fileIndex, totalFiles, phase: 'preparing', message: msg });
        if (totalImageCount >= MAX_TOTAL_IMAGES) {
          const skipMsg = `Skipped ${file.name} — image limit reached (${MAX_TOTAL_IMAGES}).`;
          onProgress(skipMsg);
          onProgressEvent?.({ fileName: file.name, fileIndex, totalFiles, phase: 'skipped', message: skipMsg });
          continue;
        }
        const reencoded = await reencodeImageToJpeg(await readAsDataUri(file));
        prepared.push({
          name: file.name,
          kind: 'image',
          text: '',
          imageDataUris: [reencoded],
          pageCount: 1,
          truncated: false,
        });
        onProgressEvent?.({
          fileName: file.name,
          fileIndex,
          totalFiles,
          phase: 'done',
          message: `Prepared ${file.name}`,
          percent: 100,
        });
        break;
      }
    }
    // Running total of derived images that will travel in the request.
    // Added here — once — so direct images and PDF scanned pages are each
    // counted exactly once against MAX_TOTAL_IMAGES.
    totalImageCount += prepared.length ? prepared[prepared.length - 1].imageDataUris.length : 0;
  }

  // Transport normalization: a single >1MB multi-element image array trips the
  // React Flight action guard, so every document is split into sub-1MB
  // sibling entries before returning. The server reassembles via
  // `transportImageRef`.
  return prepared.flatMap(splitForTransport);
}
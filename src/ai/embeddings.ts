/**
 * Zero-cost Gemini embedding helper (`gemini-embedding-001` REST v1beta).
 *
 * Uses `taskType: "SEMANTIC_SIMILARITY"` and `outputDimensionality: 768` by default,
 * with mandatory manual L2 normalization into `Float32Array` (truncated MRL vectors
 * below 3072 dims are NOT auto-normalized by Google's REST API).
 *
 * Fails gracefully (returns `null`) on missing keys, network errors, timeouts, or
 * HTTP errors so callers can fall back to Layer 1 lexical dedupe.
 */

import { tryGetGeminiApiKeySync } from '@/ai/key-resolver';

export const GEMINI_EMBEDDING_MODEL = 'gemini-embedding-001';
export const DEFAULT_EMBEDDING_DIMENSIONS = 768;
const GEMINI_EMBEDDING_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_EMBED_TIMEOUT_MS = 8_000;

export type EmbeddingTaskType =
  | 'SEMANTIC_SIMILARITY'
  | 'RETRIEVAL_DOCUMENT'
  | 'RETRIEVAL_QUERY'
  | 'CLASSIFICATION'
  | 'CLUSTERING';

export interface EmbeddingOptions {
  apiKey?: string;
  taskType?: EmbeddingTaskType;
  outputDimensionality?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

/** Manually L2-normalizes a vector into a `Float32Array`. Zero-norm vectors remain zeroed. */
export function l2Normalize(values: ArrayLike<number>): Float32Array {
  const out = new Float32Array(values.length);
  let sumSq = 0;
  for (let i = 0; i < values.length; i++) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) continue;
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0 || !Number.isFinite(norm)) return new Float32Array(values.length);
  for (let i = 0; i < out.length; i++) {
    out[i] /= norm;
  }
  return out;
}

/** Computes exact dot product between two `Float32Array` vectors of equal length. */
export function dotProduct(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new RangeError(`Embedding dimension mismatch: ${a.length} vs ${b.length}`);
  }
  if (a.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

/**
 * Cosine similarity for L2-normalized `Float32Array` vectors (equivalent to dot product).
 */
export function cosineSimilarityNormalized(a: Float32Array, b: Float32Array): number {
  return dotProduct(a, b);
}

/**
 * Embeds a single text string via `gemini-embedding-001:embedContent`.
 * Returns an L2-normalized `Float32Array` or `null` on failure / missing key.
 */
export async function embedText(
  text: string,
  opts: EmbeddingOptions = {}
): Promise<Float32Array | null> {
  const apiKey = opts.apiKey ?? tryGetGeminiApiKeySync();
  if (!apiKey || !text.trim()) return null;

  const taskType = opts.taskType ?? 'SEMANTIC_SIMILARITY';
  const outputDimensionality = opts.outputDimensionality ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;

  const url = `${GEMINI_EMBEDDING_BASE}/${encodeURIComponent(GEMINI_EMBEDDING_MODEL)}:embedContent`;
  const body = {
    model: `models/${GEMINI_EMBEDDING_MODEL}`,
    content: { parts: [{ text }] },
    taskType,
    outputDimensionality,
  };

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { embedding?: { values?: number[] } };
    const values = data?.embedding?.values;
    if (!Array.isArray(values) || values.length === 0) return null;
    return l2Normalize(values);
  } catch {
    return null;
  }
}

/**
 * Batch-embeds multiple texts via `gemini-embedding-001:batchEmbedContents`.
 * Returns an array of L2-normalized `Float32Array` vectors (aligned by index),
 * or `null` if no key is configured or the request fails.
 */
export async function embedTextsBatch(
  texts: string[],
  opts: EmbeddingOptions = {}
): Promise<Array<Float32Array | null> | null> {
  if (texts.length === 0) return [];
  if (texts.length === 1) {
    const single = await embedText(texts[0], opts);
    return single ? [single] : null;
  }

  const apiKey = opts.apiKey ?? tryGetGeminiApiKeySync();
  if (!apiKey) return null;

  const taskType = opts.taskType ?? 'SEMANTIC_SIMILARITY';
  const outputDimensionality = opts.outputDimensionality ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;

  const url = `${GEMINI_EMBEDDING_BASE}/${encodeURIComponent(GEMINI_EMBEDDING_MODEL)}:batchEmbedContents`;
  const body = {
    requests: texts.map((text) => ({
      model: `models/${GEMINI_EMBEDDING_MODEL}`,
      content: { parts: [{ text }] },
      taskType,
      outputDimensionality,
    })),
  };

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { embeddings?: Array<{ values?: number[] }> };
    if (!Array.isArray(data?.embeddings) || data.embeddings.length !== texts.length) {
      return null;
    }
    return data.embeddings.map((entry) =>
      Array.isArray(entry?.values) && entry.values.length > 0
        ? l2Normalize(entry.values)
        : null
    );
  } catch {
    return null;
  }
}

import {
  getConfiguredKeys,
  getGeminiApiKey,
  isAuthError as isResolverAuthError,
  isQuotaError as isResolverQuotaError,
  markKeyCooldown,
  parseRetryDelayMs,
} from '@/ai/key-resolver';
import { repairJson } from '@/ai/json-repair';
import { ACTIVE_MODEL_CHAIN, getRecommendedModel, resolveModel } from '@/config/gemini-models';
import { COLLECTIONS } from '@/lib/constants';
import { z } from 'genkit';

export const SHUTDOWN_MODEL_PREFIXES = [
  'gemini-2.0',
  'gemini-1.5',
  'gemini-2.5',
  'gemini-3-flash-preview',
] as const;

export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const SETTINGS_CACHE_TTL_MS = 30_000;

export interface AiPlatformConfig {
  enabled: boolean;
  defaultModel: string;
  maxPdfSizeBytes: number;
  critiqueEnabled: boolean;
}

export type GeminiErrorCategory = 'quota' | 'auth' | 'not_found' | 'overload' | 'timeout' | 'other';

export type GeminiRestPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } };

export interface GeminiRestResponse {
  text: string;
  thoughtsTokenCount: number;
  finishReason?: string;
}

export class GeminiHttpError extends Error {
  readonly status: number;
  readonly retryDelayMs: number | null;
  readonly category: GeminiErrorCategory;
  readonly rawBody: string;

  constructor(opts: {
    status: number;
    message: string;
    category: GeminiErrorCategory;
    retryDelayMs?: number | null;
    rawBody?: string;
  }) {
    super(opts.message);
    this.name = 'GeminiHttpError';
    this.status = opts.status;
    this.category = opts.category;
    this.retryDelayMs = opts.retryDelayMs ?? null;
    this.rawBody = opts.rawBody ?? '';
  }
}

/**
 * Converts verbose Google SDK / REST errors into concise, user-safe messages
 * without API endpoint URLs or query-string credentials.
 */
export function sanitizeGeminiErrorMessage(raw: unknown, maxLen = 220): string {
  let text = raw instanceof Error ? raw.message : String(raw ?? '');

  // Strip Genkit/GoogleGenerativeAI verbose URL prefix.
  text = text.replace(/\[GoogleGenerativeAI Error\]:\s*Error fetching from https?:\/\/[^\s:]+:\s*/gi, '');
  text = text.replace(/Error fetching from https?:\/\/[^\s:]+:\s*/gi, '');
  text = text.replace(/https?:\/\/generativelanguage\.googleapis\.com[^\s"')\]]*/gi, '');
  text = text.replace(/([?&]key=)[^&\s"')\]]+/gi, '$1[REDACTED]');

  // If the remainder contains a JSON error payload from Google REST, extract code/status/message.
  const jsonStart = text.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart)) as {
        error?: { code?: number; status?: string; message?: string };
      };
      if (parsed?.error?.message) {
        const codePart = parsed.error.code ? `HTTP ${parsed.error.code}` : '';
        const statusPart = parsed.error.status ? ` (${parsed.error.status})` : '';
        const prefix = codePart || statusPart ? `${codePart}${statusPart}: ` : '';
        text = `${prefix}${parsed.error.message}`;
      }
    } catch {
      // Keep cleaned plain-text fallback when JSON is truncated or non-standard.
    }
  }

  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return 'Unknown AI error';
  return text.length > maxLen ? `${text.slice(0, maxLen - 1).trimEnd()}…` : text;
}

export function isNotFoundError(err: unknown): boolean {
  if (err instanceof GeminiHttpError) return err.status === 404 || err.category === 'not_found';
  const status = (err as { status?: unknown })?.status;
  if (status === 404 || status === '404') return true;
  const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
  return (
    msg.includes('http 404') ||
    msg.includes('[404') ||
    msg.includes('not_found') ||
    msg.includes('is not found') ||
    msg.includes('model not found') ||
    msg.includes('no longer available to new users')
  );
}

export function isOverloadError(err: unknown): boolean {
  if (err instanceof GeminiHttpError) return err.status === 503 || err.category === 'overload';
  const status = (err as { status?: unknown })?.status;
  if (status === 503 || status === '503') return true;
  const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
  return (
    msg.includes('http 503') ||
    msg.includes('[503') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('service unavailable') ||
    msg.includes('503 service')
  );
}

export function isRestTimeoutError(err: unknown): boolean {
  if (err instanceof GeminiHttpError) return err.category === 'timeout';
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
    const msg = err.message;
    if (msg.includes('TIMEOUT:')) return true;
    const lower = msg.toLowerCase();
    return lower.includes('timed out') || lower.includes('aborted due to timeout');
  }
  const lower = String(err ?? '').toLowerCase();
  return lower.includes('timeout:') || lower.includes('timed out') || lower.includes('aborted due to timeout');
}

function classifyHttpError(status: number, bodyText: string): GeminiErrorCategory {
  if (status === 404) return 'not_found';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'quota';
  if (status === 503) return 'overload';
  const lower = bodyText.toLowerCase();
  if (lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('unauthenticated')) {
    return 'auth';
  }
  if (lower.includes('resource_exhausted') || lower.includes('quota')) {
    return 'quota';
  }
  if (lower.includes('no longer available') || lower.includes('not found')) {
    return 'not_found';
  }
  if (lower.includes('high demand') || lower.includes('overloaded')) {
    return 'overload';
  }
  return 'other';
}

export function omitsDeprecatedSamplingParams(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  if (normalized === 'gemini-3.5-flash-lite' || normalized.includes('flash-lite-latest')) {
    return true;
  }
  return /^gemini-(?:3\.(?:[6-9]|\d{2,})|[4-9]\d*)(?:[.-]|$)/.test(normalized);
}

export async function callGeminiRest(opts: {
  model: string;
  apiKey: string;
  parts: GeminiRestPart[];
  timeoutMs: number;
  timeoutLabel?: string;
  jsonMode?: boolean;
  responseSchema?: Record<string, unknown>;
  maxOutputTokens?: number;
  temperature?: number;
}): Promise<GeminiRestResponse> {
  const label = opts.timeoutLabel ?? `Gemini:${opts.model}`;
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(opts.model)}:generateContent`;

  const generationConfig: Record<string, unknown> = {};
  if (opts.jsonMode || opts.responseSchema) {
    generationConfig.responseMimeType = 'application/json';
  }
  if (opts.responseSchema) {
    generationConfig.responseSchema = opts.responseSchema;
  }
  if (typeof opts.maxOutputTokens === 'number') {
    generationConfig.maxOutputTokens = opts.maxOutputTokens;
  }
  // Google deprecates temperature/top_p/top_k starting with gemini-3.5-flash-lite
  // and gemini-3.6+ (including gemini-4* and rolling flash-lite-latest aliases).
  if (typeof opts.temperature === 'number' && !omitsDeprecatedSamplingParams(opts.model)) {
    generationConfig.temperature = opts.temperature;
  }

  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts: opts.parts }],
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  };

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Pass API key in header rather than query string so URLs never carry secrets.
        'x-goog-api-key': opts.apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    if (isRestTimeoutError(err)) {
      throw new Error(`TIMEOUT:${label} exceeded ${opts.timeoutMs}ms`);
    }
    throw new Error(sanitizeGeminiErrorMessage(err));
  }

  const rawText = await res.text();
  if (!res.ok) {
    let parsedErr: { error?: { code?: number; status?: string; message?: string; details?: unknown } } | null = null;
    try {
      parsedErr = JSON.parse(rawText) as {
        error?: { code?: number; status?: string; message?: string; details?: unknown };
      };
    } catch {
      parsedErr = null;
    }

    const category = classifyHttpError(res.status, rawText);
    const retryDelayMs = parseRetryDelayMs({
      message: parsedErr?.error?.message ?? rawText,
      details: parsedErr?.error?.details,
    });
    const statusText = parsedErr?.error?.status ? ` (${parsedErr.error.status})` : '';
    const detailText = parsedErr?.error?.message ?? rawText;
    const cleanMsg = sanitizeGeminiErrorMessage(`HTTP ${res.status}${statusText}: ${detailText}`);

    throw new GeminiHttpError({
      status: res.status,
      message: cleanMsg,
      category,
      retryDelayMs,
      rawBody: rawText.slice(0, 1500),
    });
  }

  let data: {
    candidates?: Array<{
      finishReason?: string;
      content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    }>;
    usageMetadata?: { thoughtsTokenCount?: number };
  };
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`PARSE_FAILED_${opts.model}: invalid JSON envelope from Gemini REST`);
  }

  const candidate = data?.candidates?.[0];
  const responseParts = candidate?.content?.parts ?? [];
  const text = responseParts
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text ?? '')
    .join('');

  return {
    text,
    thoughtsTokenCount: data?.usageMetadata?.thoughtsTokenCount ?? 0,
    finishReason: candidate?.finishReason,
  };
}

let cachedConfig: { value: AiPlatformConfig; at: number } | null = null;

export function clearAiPlatformConfigCache(): void {
  cachedConfig = null;
}

export async function getAiPlatformConfig(): Promise<AiPlatformConfig> {
  const now = Date.now();
  if (cachedConfig && now - cachedConfig.at < SETTINGS_CACHE_TTL_MS) {
    return cachedConfig.value;
  }

  const defaults: AiPlatformConfig = {
    enabled: true,
    defaultModel: getRecommendedModel().id,
    maxPdfSizeBytes: 10 * 1024 * 1024,
    critiqueEnabled: false,
  };

  try {
    const { getAdminDb } = await import('@/lib/firebase-admin');
    const snap = await getAdminDb().collection(COLLECTIONS.PLATFORM_SETTINGS).doc('global').get();
    const ai = snap.data()?.ai as Record<string, unknown> | undefined;
    if (ai) {
      const enabled = typeof ai.enabled === 'boolean' ? ai.enabled : true;
      const rawModel = typeof ai.defaultModel === 'string' ? ai.defaultModel : undefined;
      const safeModel = rawModel && !SHUTDOWN_MODEL_PREFIXES.some((p) => rawModel.startsWith(p))
        ? resolveModel(rawModel)
        : defaults.defaultModel;
      const maxMb = typeof ai.maxPdfSize === 'number' && Number.isFinite(ai.maxPdfSize)
        ? Math.min(Math.max(Math.floor(ai.maxPdfSize), 1), 50)
        : 10;
      const critiqueEnabled = ai.critiqueEnabled === true;
      const value: AiPlatformConfig = {
        enabled,
        defaultModel: safeModel,
        maxPdfSizeBytes: maxMb * 1024 * 1024,
        critiqueEnabled,
      };
      cachedConfig = { value, at: now };
      return value;
    }
  } catch {
    // Fall back to defaults on transient Firestore error
  }

  cachedConfig = { value: defaults, at: now };
  return defaults;
}

export async function resolveActiveModelChain(): Promise<string[]> {
  const cfg = await getAiPlatformConfig();
  const candidates = [cfg.defaultModel, ...ACTIVE_MODEL_CHAIN].filter(
    (m) => !SHUTDOWN_MODEL_PREFIXES.some((p) => m.startsWith(p))
  );
  return [...new Set(candidates)];
}

export async function runWithAiModelAndKeyRotation<TOutput>(opts: {
  prompt: string;
  schema: z.ZodType<TOutput>;
  timeoutMs: number;
  timeoutLabel: string;
  scope?: string;
}): Promise<{ response: { output?: TOutput; text?: string }; model: string }> {
  const cfg = await getAiPlatformConfig();
  if (!cfg.enabled) {
    throw new Error('AI_DISABLED: AI features are currently disabled by an administrator.');
  }

  const configuredKeys = getConfiguredKeys();
  if (configuredKeys.length === 0) {
    throw new Error('GEMINI_API_KEY_MISSING: No Gemini API keys configured.');
  }

  const chain = await resolveActiveModelChain();
  let lastError: unknown = null;

  for (const modelName of chain) {
    const triedKeys = new Set<string>();
    const maxKeyAttempts = configuredKeys.length;

    for (let attempt = 0; attempt < maxKeyAttempts; attempt++) {
      let apiKey: string | null = null;
      try {
        apiKey = await getGeminiApiKey(opts.scope);
        if (triedKeys.has(apiKey)) break;
        triedKeys.add(apiKey);

        const restRes = await callGeminiRest({
          model: modelName,
          apiKey,
          parts: [{ text: opts.prompt }],
          timeoutMs: opts.timeoutMs,
          timeoutLabel: opts.timeoutLabel,
          jsonMode: true,
        });

        let parsedOutput: TOutput | undefined;
        if (restRes.text) {
          try {
            const candidate = JSON.parse(repairJson(restRes.text));
            const validated = opts.schema.safeParse(candidate);
            if (validated.success) {
              parsedOutput = validated.data;
            }
          } catch {
            // Preserve raw text so caller fallback parsers can still inspect it.
          }
        }

        return {
          response: { output: parsedOutput, text: restRes.text },
          model: modelName,
        };
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('GEMINI_API_KEY_MISSING') || msg.includes('AI_DISABLED')) {
          throw err;
        }
        // Dead / retired model (404): skip remaining keys immediately and advance model.
        if (isNotFoundError(err)) {
          break;
        }
        if ((err instanceof GeminiHttpError && err.category === 'auth') || isResolverAuthError(err)) {
          if (apiKey) markKeyCooldown(apiKey, 24 * 60 * 60 * 1000);
          continue;
        }
        if ((err instanceof GeminiHttpError && err.category === 'quota') || isResolverQuotaError(err)) {
          const delayMs = err instanceof GeminiHttpError ? err.retryDelayMs : parseRetryDelayMs(err);
          if (apiKey) markKeyCooldown(apiKey, delayMs);
          continue;
        }
        // Overload (503) or timeout: advance to next model in chain immediately.
        if (isOverloadError(err) || isRestTimeoutError(err)) {
          break;
        }
        break;
      }
    }
  }

  throw lastError;
}

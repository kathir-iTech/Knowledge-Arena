import { googleAI } from '@genkit-ai/googleai';
import { createGenkitForKey } from '@/ai/genkit';
import { withGeminiKeyRotation } from '@/ai/key-resolver';
import { resolveModel, getRecommendedModel } from '@/config/gemini-models';
import { COLLECTIONS } from '@/lib/constants';
import { z } from 'genkit';

const SHUTDOWN_MODEL_PREFIXES = ['gemini-2.0', 'gemini-1.5', 'gemini-3-flash-preview'];
const FALLBACK_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-2.5-flash'];
const SETTINGS_CACHE_TTL_MS = 30_000;

export interface AiPlatformConfig {
  enabled: boolean;
  defaultModel: string;
  maxPdfSizeBytes: number;
  critiqueEnabled: boolean;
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
      const safeModel = rawModel && !SHUTDOWN_MODEL_PREFIXES.some(p => rawModel.startsWith(p))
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
  const candidates = [cfg.defaultModel, ...FALLBACK_MODELS].filter(
    m => !SHUTDOWN_MODEL_PREFIXES.some(p => m.startsWith(p))
  );
  return [...new Set(candidates)];
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tid = setTimeout(() => reject(new Error(label)), ms);
    promise.then(
      (v) => { clearTimeout(tid); resolve(v); },
      (e) => { clearTimeout(tid); reject(e); }
    );
  });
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

  const chain = await resolveActiveModelChain();
  let lastError: unknown = null;

  for (const modelName of chain) {
    try {
      const response = await withGeminiKeyRotation(async (apiKey) => {
        const tmpAi = createGenkitForKey(apiKey);
        return withTimeout(
          tmpAi.generate({
            model: googleAI.model(modelName),
            prompt: opts.prompt,
            output: { schema: opts.schema },
          }),
          opts.timeoutMs,
          opts.timeoutLabel
        );
      }, opts.scope);
      return {
        response: response as { output?: TOutput; text?: string },
        model: modelName,
      };
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('GEMINI_API_KEY_MISSING') || msg.includes('AI_DISABLED')) {
        throw err;
      }
      // Continue to next model in chain if quota/auth/model failure occurs
    }
  }

  throw lastError;
}

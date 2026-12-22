import { genkit } from 'genkit';
import { googleAI } from '@genkit-ai/googleai';

/**
 * Central Genkit instance.
 * Configured with the Google AI plugin for tactical intelligence workflows.
 * The default model is overridden per-call in PDF flow based on platform_settings.
 *
 * All key resolution is now centralized in key-resolver.ts. This file no longer
 * reads process.env.GEMINI_API_KEY directly — it delegates to getConfiguredKeys().
 * When multiple keys are configured via GEMINI_API_KEYS, per-request calls should
 * use createGenkitForKey() with a key from getGeminiApiKey(scope) instead of
 * this singleton, so quota rotation works correctly.
 */
import { getConfiguredKeys } from './key-resolver';
import { getRecommendedModel } from '@/config/gemini-models';

const DEFAULT_GENKIT_MODEL = getRecommendedModel().id;

function resolveInitialApiKey(): string | undefined {
  const keys = getConfiguredKeys();
  return keys[0];
}

const apiKey = resolveInitialApiKey();

// Note: key count is intentionally not logged — server logs must not carry
// key material (not even partial previews). Rotation state is observable via
// the key-resolver cooldown API instead.

export const ai = genkit({
  plugins: [
    googleAI(apiKey ? { apiKey } : undefined)
  ],
  // Uses the verified recommended model from src/config/gemini-models.ts.
  model: googleAI.model(DEFAULT_GENKIT_MODEL),
});

/**
 * Create a Genkit instance bound to a specific Gemini API key.
 * Use this for per-request generation so key rotation on 429 works correctly.
 * The singleton `ai` above is still used for flow definitions (defineFlow/definePrompt).
 */
export function createGenkitForKey(apiKeyForRequest: string) {
  return genkit({
    plugins: [googleAI({ apiKey: apiKeyForRequest })],
    model: googleAI.model(DEFAULT_GENKIT_MODEL),
  });
}
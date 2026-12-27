/**
 * Gemini Model Configuration
 *
 * Central catalog and single source of truth for active Gemini models.
 */

export type ModelPricingTier = 'free-eligible' | 'paid-doubles-2027' | 'legacy' | 'retired';

export interface ModelCapabilities {
  supportsTemperature: boolean;
  supportsMinimalThinking: boolean;
  supportsThinkingLevel: boolean;
  pricingTier: ModelPricingTier;
  eolDate?: string;
  notes?: string;
}

export interface GeminiModel {
  id: string;
  displayName: string;
  description: string;
  generation: number;
  category: 'flash-lite' | 'flash' | 'pro';
  speed: 1 | 2 | 3 | 4 | 5;
  reasoning: 1 | 2 | 3 | 4 | 5;
  recommended: boolean;
  deprecated: boolean;
  available: boolean;
  bestFor: string;
  badges: string[];
}

/**
 * Single source of truth for runtime fallback order (pinned, zero-cost Free Tier).
 * - gemini-3.5-flash-lite is the primary pinned model.
 * - gemini-3.1-flash-lite is the pinned fallback (EOL: May 7, 2027).
 * - gemini-flash-lite-latest (rolling alias) and gemini-3.8-flash (pricing
 *   doubles Jan 1, 2027 and rejects thinkingLevel: "minimal") are retired from
 *   the default chain and kept in metadata/lookup maps for logs and UI labels.
 */
export const ACTIVE_MODEL_CHAIN = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
] as const;

const ACTIVE_CHAIN_RANK = new Map<string, number>(
  ACTIVE_MODEL_CHAIN.map((id, idx) => [id, idx])
);

export const MODEL_CAPABILITIES: Record<string, ModelCapabilities> = {
  'gemini-3.5-flash-lite': {
    supportsTemperature: false,
    supportsMinimalThinking: true,
    supportsThinkingLevel: true,
    pricingTier: 'free-eligible',
    notes: 'Primary pinned zero-cost model. Sampling params stripped on Gemini 3/4.',
  },
  'gemini-3.1-flash-lite': {
    supportsTemperature: false,
    supportsMinimalThinking: true,
    supportsThinkingLevel: true,
    pricingTier: 'free-eligible',
    eolDate: '2027-05-07',
    notes: 'Pinned fallback model; EOL is May 7, 2027. Sampling params stripped on Gemini 3/4.',
  },
  'gemini-flash-lite-latest': {
    supportsTemperature: false,
    supportsMinimalThinking: true,
    supportsThinkingLevel: true,
    pricingTier: 'legacy',
    notes: 'Retired from default chain: rolling alias lacks pinned reproducibility.',
  },
  'gemini-3.8-flash': {
    supportsTemperature: false,
    supportsMinimalThinking: false,
    supportsThinkingLevel: true,
    pricingTier: 'paid-doubles-2027',
    notes: 'Retired from default chain: pricing doubles Jan 1, 2027 and rejects thinkingLevel: "minimal" (clamped to "LOW").',
  },
  'gemini-3.6-flash': {
    supportsTemperature: false,
    supportsMinimalThinking: false,
    supportsThinkingLevel: true,
    pricingTier: 'legacy',
    notes: 'Legacy Flash model; manual opt-in only.',
  },
  'gemini-3.5-flash': {
    supportsTemperature: false,
    supportsMinimalThinking: false,
    supportsThinkingLevel: true,
    pricingTier: 'retired',
    notes: 'Deprecated by Google.',
  },
  'gemini-2.5-flash-lite': {
    supportsTemperature: true,
    supportsMinimalThinking: false,
    supportsThinkingLevel: false,
    pricingTier: 'retired',
    notes: 'Retired by Google (HTTP 404).',
  },
  'gemini-2.5-flash': {
    supportsTemperature: true,
    supportsMinimalThinking: false,
    supportsThinkingLevel: false,
    pricingTier: 'retired',
    notes: 'Retired by Google (HTTP 404).',
  },
  'gemini-2.5-pro': {
    supportsTemperature: true,
    supportsMinimalThinking: false,
    supportsThinkingLevel: false,
    pricingTier: 'retired',
    notes: 'Retired by Google (HTTP 404).',
  },
};

export function isGemini3Or4Model(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  if (normalized.includes('flash-lite-latest')) return true;
  return /^gemini-[34](?:\.\d+)?(?:[.-]|$)/.test(normalized);
}

export function getModelCapabilities(modelId: string): ModelCapabilities {
  const normalized = modelId.trim().toLowerCase();
  const exact = MODEL_CAPABILITIES[normalized];
  if (exact) return exact;
  if (isGemini3Or4Model(normalized)) {
    return {
      supportsTemperature: false,
      supportsMinimalThinking: !normalized.includes('3.8-flash'),
      supportsThinkingLevel: true,
      pricingTier: normalized.includes('3.8-flash') ? 'paid-doubles-2027' : 'legacy',
    };
  }
  return {
    supportsTemperature: true,
    supportsMinimalThinking: false,
    supportsThinkingLevel: false,
    pricingTier: 'legacy',
  };
}

const MODELS: GeminiModel[] = [
  {
    id: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash-Lite',
    description: 'Primary pinned zero-cost model for structured MCQ JSON generation',
    generation: 3.5,
    category: 'flash-lite',
    speed: 5,
    reasoning: 4,
    recommended: true,
    deprecated: false,
    available: true,
    bestFor: 'AI PDF Forge, Copilot, Mind Maps & Explanations',
    badges: ['Recommended', 'Pinned Primary'],
  },
  {
    id: 'gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash-Lite',
    description: 'Pinned low-latency fallback for structured MCQ JSON (EOL: May 7, 2027)',
    generation: 3.1,
    category: 'flash-lite',
    speed: 5,
    reasoning: 4,
    recommended: false,
    deprecated: false,
    available: true,
    bestFor: 'Fast fallback generation and structured JSON',
    badges: ['Pinned Fallback', 'EOL 2027-05-07'],
  },
  {
    id: 'gemini-flash-lite-latest',
    displayName: 'Gemini Flash-Lite Latest',
    description: 'Retired from default chain — rolling alias kept for historical logs and labels',
    generation: 3.5,
    category: 'flash-lite',
    speed: 4,
    reasoning: 4,
    recommended: false,
    deprecated: true,
    available: false,
    bestFor: 'Legacy log label only',
    badges: ['Retired Alias'],
  },
  {
    id: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    description: 'Retired from default chain (pricing doubles Jan 1, 2027; rejects thinkingLevel: "minimal")',
    generation: 3.8,
    category: 'flash',
    speed: 3,
    reasoning: 5,
    recommended: false,
    deprecated: false,
    available: true,
    bestFor: 'Manual opt-in only (not in default chain)',
    badges: ['Manual Opt-In', 'No Minimal Thinking'],
  },
  {
    id: 'gemini-3.6-flash',
    displayName: 'Gemini 3.6 Flash',
    description: 'Legacy Flash model — prone to HTTP 503 demand spikes and timeouts',
    generation: 3.6,
    category: 'flash',
    speed: 2,
    reasoning: 4,
    recommended: false,
    deprecated: false,
    available: true,
    bestFor: 'Manual opt-in only (not recommended)',
    badges: ['High Demand'],
  },
  {
    id: 'gemini-3.5-flash',
    displayName: 'Gemini 3.5 Flash',
    description: 'Deprecated by Google (auto-routed to Gemini 3.6 Flash); use Gemini 3.5/3.1 Flash-Lite',
    generation: 3.5,
    category: 'flash',
    speed: 2,
    reasoning: 4,
    recommended: false,
    deprecated: true,
    available: false,
    bestFor: 'Unavailable (deprecated)',
    badges: ['Deprecated'],
  },
  {
    id: 'gemini-2.5-flash-lite',
    displayName: 'Gemini 2.5 Flash-Lite',
    description: 'Retired by Google for new users (HTTP 404); replaced by Gemini 3.5/3.1 Flash-Lite',
    generation: 2.5,
    category: 'flash-lite',
    speed: 4,
    reasoning: 3,
    recommended: false,
    deprecated: true,
    available: false,
    bestFor: 'Unavailable (deprecated)',
    badges: ['Deprecated'],
  },
  {
    id: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    description: 'Retired by Google for new users (HTTP 404); replaced by Gemini 3.5 Flash-Lite',
    generation: 2.5,
    category: 'flash',
    speed: 3,
    reasoning: 4,
    recommended: false,
    deprecated: true,
    available: false,
    bestFor: 'Unavailable (deprecated)',
    badges: ['Deprecated'],
  },
  {
    id: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    description: 'Retired by Google for new users (HTTP 404); replaced by Gemini 3.5 Flash-Lite',
    generation: 2.5,
    category: 'pro',
    speed: 2,
    reasoning: 5,
    recommended: false,
    deprecated: true,
    available: false,
    bestFor: 'Unavailable (deprecated)',
    badges: ['Deprecated'],
  },
];

const CATEGORY_ORDER: Record<string, number> = {
  'flash-lite': 0,
  'flash': 1,
  'pro': 2,
};

function sortModels(a: GeminiModel, b: GeminiModel): number {
  if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
  const rankA = ACTIVE_CHAIN_RANK.get(a.id);
  const rankB = ACTIVE_CHAIN_RANK.get(b.id);
  if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
  if (rankA !== undefined) return -1;
  if (rankB !== undefined) return 1;
  if (a.generation !== b.generation) return b.generation - a.generation;
  return (CATEGORY_ORDER[a.category] ?? 99) - (CATEGORY_ORDER[b.category] ?? 99);
}

export function getAvailableModels(): GeminiModel[] {
  return MODELS
    .filter((m) => m.available && !m.deprecated)
    .sort(sortModels);
}

export function getRecommendedModel(): GeminiModel {
  const model = MODELS.find((m) => m.recommended && m.available && !m.deprecated);
  if (!model) {
    const fallback = MODELS.find((m) => m.available && !m.deprecated);
    if (!fallback) throw new Error('No available Gemini models configured');
    return fallback;
  }
  return model;
}

export function getModel(id: string): GeminiModel | undefined {
  return MODELS.find((m) => m.id === id);
}

export function resolveModel(modelId: string | undefined | null): string {
  if (!modelId) return getRecommendedModel().id;
  const model = getModel(modelId);
  if (!model || model.deprecated || !model.available) {
    console.warn(`[GeminiModels] Unknown or unavailable model "${modelId}", falling back to "${getRecommendedModel().id}"`);
    return getRecommendedModel().id;
  }
  return model.id;
}

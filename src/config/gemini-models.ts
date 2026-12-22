/**
 * Gemini Model Configuration
 *
 * Central catalog and single source of truth for active Gemini models.
 */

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
 * Single source of truth for runtime fallback order.
 * Empirically verified against live keys:
 * - gemini-3.1-flash-lite & gemini-3.5-flash-lite respond in ~2-5s (thought=0)
 * - gemini-flash-lite-latest serves as rolling flash-lite fallback (~4-8s)
 * - gemini-3.8-flash serves as deep-reasoning fallback (slower / occasional 503)
 */
export const ACTIVE_MODEL_CHAIN = [
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.8-flash',
] as const;

const ACTIVE_CHAIN_RANK = new Map<string, number>(
  ACTIVE_MODEL_CHAIN.map((id, idx) => [id, idx])
);

const MODELS: GeminiModel[] = [
  {
    id: 'gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash-Lite',
    description: 'Fastest verified model for structured MCQ JSON with zero thinking overhead',
    generation: 3.1,
    category: 'flash-lite',
    speed: 5,
    reasoning: 4,
    recommended: true,
    deprecated: false,
    available: true,
    bestFor: 'AI PDF Forge, Copilot, Mind Maps & Explanations',
    badges: ['Recommended', 'Fastest'],
  },
  {
    id: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash-Lite',
    description: 'Low-latency verified fallback for high-throughput question generation',
    generation: 3.5,
    category: 'flash-lite',
    speed: 5,
    reasoning: 4,
    recommended: false,
    deprecated: false,
    available: true,
    bestFor: 'Fast fallback generation and structured JSON',
    badges: ['Fast Fallback'],
  },
  {
    id: 'gemini-flash-lite-latest',
    displayName: 'Gemini Flash-Lite Latest',
    description: 'Rolling Google alias tracking the latest Flash-Lite release',
    generation: 3.5,
    category: 'flash-lite',
    speed: 4,
    reasoning: 4,
    recommended: false,
    deprecated: false,
    available: true,
    bestFor: 'Resilient Flash-Lite fallback',
    badges: ['Rolling Alias'],
  },
  {
    id: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    description: 'Higher-reasoning model; slower and subject to occasional demand spikes',
    generation: 3.8,
    category: 'flash',
    speed: 3,
    reasoning: 5,
    recommended: false,
    deprecated: false,
    available: true,
    bestFor: 'Complex reasoning fallback when latency allows',
    badges: ['Deep Reasoning'],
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
    description: 'Deprecated by Google (auto-routed to Gemini 3.6 Flash); use Gemini 3.1/3.5 Flash-Lite',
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
    description: 'Retired by Google for new users (HTTP 404); replaced by Gemini 3.1/3.5 Flash-Lite',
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
    description: 'Retired by Google for new users (HTTP 404); replaced by Gemini 3.8 Flash',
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

import { NextRequest, NextResponse } from 'next/server';
import { googleAI } from '@genkit-ai/googleai';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { createGenkitForKey } from '@/ai/genkit';
import { getConfiguredKeys, getGeminiApiKey, getKeyHealth, isQuotaError, isAuthError } from '@/ai/key-resolver';
import { getAiPlatformConfig, resolveActiveModelChain } from '@/ai/runtime';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';

export const runtime = 'nodejs';
export const maxDuration = 30;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tid = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => { clearTimeout(tid); resolve(v); },
      (e) => { clearTimeout(tid); reject(e); }
    );
  });
}

export async function GET(req: NextRequest) {
  const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const probe = req.nextUrl.searchParams.get('probe') === '1';
  if (probe) {
    const rl = await enforceRateLimit(`forge:health:${auth.uid}`, Limits.AI_API_PER_USER, {
      actor: auth.uid,
      actorRole: auth.role,
      target: 'forge:health',
    });
    if (rl) return rl;
  }

  const aiCfg = await getAiPlatformConfig();
  const keyHealth = getKeyHealth();
  const configuredKeys = getConfiguredKeys().length;
  const readyKeys = keyHealth.filter((k) => !k.inCooldown).length;
  const coolingKeys = keyHealth.length - readyKeys;
  const modelChain = await resolveActiveModelChain();

  let modelProbes: Array<{
    model: string;
    ok: boolean;
    latencyMs: number;
    category?: 'quota' | 'auth' | 'not_found' | 'timeout' | 'other';
    error?: string;
  }> | undefined;

  if (probe && aiCfg.enabled && configuredKeys > 0) {
    modelProbes = [];
    for (const model of modelChain) {
      const started = Date.now();
      try {
        const apiKey = await getGeminiApiKey();
        const tmpAi = createGenkitForKey(apiKey);
        await withTimeout(
          tmpAi.generate({
            model: googleAI.model(model),
            prompt: 'Reply with the single word OK.',
          }),
          10_000,
          `probe:${model}`
        );
        modelProbes.push({ model, ok: true, latencyMs: Date.now() - started });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const lower = raw.toLowerCase();
        const category = isAuthError(err)
          ? 'auth'
          : isQuotaError(err)
            ? 'quota'
            : lower.includes('not found') || lower.includes('404')
              ? 'not_found'
              : lower.includes('timed out')
                ? 'timeout'
                : 'other';
        modelProbes.push({
          model,
          ok: false,
          latencyMs: Date.now() - started,
          category,
          error: raw.slice(0, 220),
        });
      }
    }
  }

  return NextResponse.json({
    enabled: aiCfg.enabled,
    defaultModel: aiCfg.defaultModel,
    modelChain,
    configuredKeys,
    readyKeys,
    coolingKeys,
    keyHealth: keyHealth.map((k) => ({
      index: k.index,
      inCooldown: k.inCooldown,
      cooldownRemainingMs: k.cooldownRemainingMs,
    })),
    ...(modelProbes ? { modelProbes } : {}),
  });
}

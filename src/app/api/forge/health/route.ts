import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { getConfiguredKeys, getKeyHealth, isAuthError, isQuotaError } from '@/ai/key-resolver';
import {
  callGeminiRest,
  GeminiHttpError,
  getAiPlatformConfig,
  isNotFoundError,
  isOverloadError,
  isRestTimeoutError,
  resolveActiveModelChain,
  sanitizeGeminiErrorMessage,
} from '@/ai/runtime';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';

export const runtime = 'nodejs';
export const maxDuration = 30;

const PROBE_TIMEOUT_MS = 8_000;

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
  const allKeys = getConfiguredKeys();
  const configuredKeys = allKeys.length;
  const readyKeys = keyHealth.filter((k) => !k.inCooldown).length;
  const coolingKeys = keyHealth.length - readyKeys;
  const modelChain = await resolveActiveModelChain();

  let modelProbes: Array<{
    model: string;
    ok: boolean;
    latencyMs: number;
    category?: 'quota' | 'auth' | 'not_found' | 'overload' | 'timeout' | 'other';
    error?: string;
  }> | undefined;

  if (probe && aiCfg.enabled && configuredKeys > 0) {
    const readyPool = allKeys.filter((_, idx) => !keyHealth[idx]?.inCooldown);
    const probeKeys = readyPool.length > 0 ? readyPool : allKeys;

    modelProbes = await Promise.all(
      modelChain.map(async (model, idx) => {
        const started = Date.now();
        const apiKey = probeKeys[idx % probeKeys.length];
        try {
          await callGeminiRest({
            model,
            apiKey,
            parts: [{ text: 'Reply with the single word OK.' }],
            timeoutMs: PROBE_TIMEOUT_MS,
            timeoutLabel: `probe:${model}`,
            maxOutputTokens: 16,
          });
          return { model, ok: true, latencyMs: Date.now() - started };
        } catch (err) {
          const category =
            (err instanceof GeminiHttpError && err.category === 'auth') || isAuthError(err)
              ? 'auth'
              : (err instanceof GeminiHttpError && err.category === 'quota') || isQuotaError(err)
                ? 'quota'
                : isNotFoundError(err)
                  ? 'not_found'
                  : isOverloadError(err)
                    ? 'overload'
                    : isRestTimeoutError(err)
                      ? 'timeout'
                      : 'other';
          return {
            model,
            ok: false,
            latencyMs: Date.now() - started,
            category,
            error: sanitizeGeminiErrorMessage(err, 180),
          };
        }
      })
    );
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

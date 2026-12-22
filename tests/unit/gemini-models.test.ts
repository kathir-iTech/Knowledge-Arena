import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'genkit';
import {
  ACTIVE_MODEL_CHAIN,
  getAvailableModels,
  getModel,
  getRecommendedModel,
  resolveModel,
} from '@/config/gemini-models';
import {
  callGeminiRest,
  clearAiPlatformConfigCache,
  isNotFoundError,
  isOverloadError,
  isRestTimeoutError,
  omitsDeprecatedSamplingParams,
  resolveActiveModelChain,
  runWithAiModelAndKeyRotation,
  sanitizeGeminiErrorMessage,
  SHUTDOWN_MODEL_PREFIXES,
} from '@/ai/runtime';
import { _resetKeyResolverForTesting } from '@/ai/key-resolver';

test('ACTIVE_MODEL_CHAIN is the single source of truth with verified active models only', () => {
  assert.deepEqual([...ACTIVE_MODEL_CHAIN], [
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-3.8-flash',
  ]);
  assert.equal(getRecommendedModel().id, 'gemini-3.1-flash-lite');

  for (const deprecatedId of ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite']) {
    const model = getModel(deprecatedId);
    assert.ok(model, `${deprecatedId} should remain in catalog as deprecated`);
    assert.equal(model.deprecated, true);
    assert.equal(model.available, false);
    assert.equal(resolveModel(deprecatedId), 'gemini-3.1-flash-lite');
  }

  const deprecatedFlash35 = getModel('gemini-3.5-flash');
  assert.ok(deprecatedFlash35);
  assert.equal(deprecatedFlash35.deprecated, true);
  assert.equal(deprecatedFlash35.available, false);
  assert.equal(resolveModel('gemini-3.5-flash'), 'gemini-3.1-flash-lite');

  const flash36 = getModel('gemini-3.6-flash');
  assert.ok(flash36);
  assert.equal(flash36.available, true);
  assert.equal(flash36.recommended, false);

  const availableIds = getAvailableModels().map((m) => m.id);
  assert.equal(availableIds[0], 'gemini-3.1-flash-lite');
  assert.ok(!availableIds.some((id) => id.startsWith('gemini-2.5')));
  assert.ok(SHUTDOWN_MODEL_PREFIXES.includes('gemini-2.5'));
});

test('callGeminiRest omits deprecated sampling temperature for gemini-3.5-flash-lite, latest aliases, and gemini-3.6+/4 models', async () => {
  assert.equal(omitsDeprecatedSamplingParams('gemini-3.5-flash-lite'), true);
  assert.equal(omitsDeprecatedSamplingParams('gemini-flash-lite-latest'), true);
  assert.equal(omitsDeprecatedSamplingParams('gemini-3.6-flash'), true);
  assert.equal(omitsDeprecatedSamplingParams('gemini-3.8-flash'), true);
  assert.equal(omitsDeprecatedSamplingParams('gemini-4-argon'), true);
  assert.equal(omitsDeprecatedSamplingParams('gemini-3.1-flash-lite'), false);

  const prevFetch = globalThis.fetch;
  const sentConfigs: Array<{ model: string; hasTemp: boolean }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const model = url.match(/models\/([^:]+):generateContent/)?.[1] ?? 'unknown';
    const body = JSON.parse(String(init?.body ?? '{}')) as { generationConfig?: Record<string, unknown> };
    sentConfigs.push({
      model,
      hasTemp: Boolean(body.generationConfig && 'temperature' in body.generationConfig),
    });
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    for (const model of ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite']) {
      await callGeminiRest({
        model,
        apiKey: 'fake-key',
        parts: [{ text: 'ping' }],
        timeoutMs: 2000,
        temperature: 0.3,
      });
    }
    assert.deepEqual(sentConfigs, [
      { model: 'gemini-3.5-flash-lite', hasTemp: false },
      { model: 'gemini-flash-lite-latest', hasTemp: false },
      { model: 'gemini-3.6-flash', hasTemp: false },
      { model: 'gemini-3.8-flash', hasTemp: false },
      { model: 'gemini-3.1-flash-lite', hasTemp: true },
    ]);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('sanitizeGeminiErrorMessage strips verbose Google SDK URL prefixes and secrets', () => {
  const sdkError =
    '[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=SECRET123: [404 Not Found] This model is no longer available to new users.';
  const cleaned = sanitizeGeminiErrorMessage(sdkError, 180);
  assert.ok(!cleaned.includes('GoogleGenerativeAI Error'));
  assert.ok(!cleaned.includes('generativelanguage.googleapis.com'));
  assert.ok(!cleaned.includes('SECRET123'));
  assert.ok(cleaned.includes('no longer available to new users'));

  const restJson = JSON.stringify({
    error: {
      code: 503,
      status: 'UNAVAILABLE',
      message: 'This model is currently experiencing high demand.',
    },
  });
  assert.equal(
    sanitizeGeminiErrorMessage(restJson, 180),
    'HTTP 503 (UNAVAILABLE): This model is currently experiencing high demand.'
  );
});

test('error classifiers distinguish 404, 503 overload, and timeout', () => {
  assert.equal(isNotFoundError(new Error('HTTP 404 (NOT_FOUND): model not found')), true);
  assert.equal(isNotFoundError(new Error('This model is no longer available to new users.')), true);
  assert.equal(isNotFoundError(new Error('HTTP 503: high demand')), false);

  assert.equal(isOverloadError(new Error('HTTP 503 (UNAVAILABLE): high demand')), true);
  assert.equal(isOverloadError(new Error('HTTP 429: quota exceeded')), false);

  const timeoutErr = new Error('The operation was aborted due to timeout');
  timeoutErr.name = 'TimeoutError';
  assert.equal(isRestTimeoutError(timeoutErr), true);
  assert.equal(isRestTimeoutError(new Error('TIMEOUT:Gemini:test exceeded 8000ms')), true);
});

test('runWithAiModelAndKeyRotation uses REST x-goog-api-key, fast-skips 404 with 0 key retries, and falls through to healthy model', async () => {
  const prevKeys = process.env.GEMINI_API_KEYS;
  const prevFetch = globalThis.fetch;
  const g = globalThis as Record<string, unknown>;
  const prevDb = g.__firebaseDb;
  const calls: Array<{ url: string; headerKey: string | null }> = [];

  g.__firebaseDb = {
    collection: () => ({
      doc: () => ({
        get: async () => ({ exists: false, data: () => undefined }),
      }),
    }),
  };

  process.env.GEMINI_API_KEYS = 'test-key-alpha,test-key-beta,test-key-gamma';
  _resetKeyResolverForTesting();
  clearAiPlatformConfigCache();

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, headerKey: headers.get('x-goog-api-key') });
    assert.ok(!url.includes('key='), 'API key must not be placed in query string');

    if (url.includes('gemini-3.1-flash-lite:')) {
      return new Response(
        JSON.stringify({
          error: { code: 404, status: 'NOT_FOUND', message: 'no longer available to new users' },
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('gemini-3.5-flash-lite:')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ answer: 'ok-from-fallback' }) }],
              },
            },
          ],
          usageMetadata: { thoughtsTokenCount: 0 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('unexpected model', { status: 500 });
  }) as typeof fetch;

  try {
    const chain = await resolveActiveModelChain();
    assert.deepEqual(chain, [...ACTIVE_MODEL_CHAIN]);

    const res = await runWithAiModelAndKeyRotation({
      prompt: 'Return JSON { "answer": "ok" }',
      schema: z.object({ answer: z.string() }),
      timeoutMs: 5000,
      timeoutLabel: 'TEST_TIMEOUT',
    });
    assert.equal(res.model, 'gemini-3.5-flash-lite');
    assert.equal(res.response.output?.answer, 'ok-from-fallback');
    // Dead 404 model must only be called ONCE (0 retries on extra keys).
    const callsTo404 = calls.filter((c) => c.url.includes('gemini-3.1-flash-lite:'));
    assert.equal(callsTo404.length, 1);
    assert.ok(calls[0].headerKey && calls[0].headerKey.length > 0);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevDb === undefined) delete g.__firebaseDb;
    else g.__firebaseDb = prevDb;
    _resetKeyResolverForTesting();
    clearAiPlatformConfigCache();
    if (prevKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevKeys;
  }
});

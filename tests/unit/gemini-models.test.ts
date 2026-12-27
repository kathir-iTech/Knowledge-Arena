import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'genkit';
import {
  ACTIVE_MODEL_CHAIN,
  MODEL_CAPABILITIES,
  getAvailableModels,
  getModel,
  getModelCapabilities,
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
  resolveThinkingLevel,
  runWithAiModelAndKeyRotation,
  sanitizeGeminiErrorMessage,
  SHUTDOWN_MODEL_PREFIXES,
} from '@/ai/runtime';
import { _resetKeyResolverForTesting } from '@/ai/key-resolver';

test('ACTIVE_MODEL_CHAIN is pinned to zero-cost models with strict capability metadata', () => {
  assert.deepEqual([...ACTIVE_MODEL_CHAIN], [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
  ]);
  assert.equal(getRecommendedModel().id, 'gemini-3.5-flash-lite');

  assert.equal(MODEL_CAPABILITIES['gemini-3.1-flash-lite']?.eolDate, '2027-05-07');
  assert.equal(getModelCapabilities('gemini-3.8-flash').supportsMinimalThinking, false);
  assert.equal(getModelCapabilities('gemini-3.8-flash').pricingTier, 'paid-doubles-2027');
  assert.equal(getModelCapabilities('gemini-3.5-flash-lite').supportsMinimalThinking, true);
  assert.equal(getModelCapabilities('gemini-3.5-flash-lite').supportsTemperature, false);
  assert.equal(getModelCapabilities('gemini-3.1-flash-lite').supportsTemperature, false);

  for (const retiredId of ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.5-flash', 'gemini-flash-lite-latest']) {
    const model = getModel(retiredId);
    assert.ok(model, `${retiredId} should remain in catalog for logs/UI labels`);
    assert.equal(model.deprecated, true);
    assert.equal(model.available, false);
    assert.equal(resolveModel(retiredId), 'gemini-3.5-flash-lite');
  }

  const flash38 = getModel('gemini-3.8-flash');
  assert.ok(flash38, 'gemini-3.8-flash should remain in catalog metadata');
  assert.equal(flash38.recommended, false);

  const flash36 = getModel('gemini-3.6-flash');
  assert.ok(flash36);
  assert.equal(flash36.available, true);
  assert.equal(flash36.recommended, false);

  const availableIds = getAvailableModels().map((m) => m.id);
  assert.equal(availableIds[0], 'gemini-3.5-flash-lite');
  assert.equal(availableIds[1], 'gemini-3.1-flash-lite');
  assert.ok(!availableIds.includes('gemini-flash-lite-latest'));
  assert.ok(!availableIds.some((id) => id.startsWith('gemini-2.5')));
  assert.ok(SHUTDOWN_MODEL_PREFIXES.includes('gemini-2.5'));
});

test('callGeminiRest strips temperature/topP/topK on all Gemini 3/4 models, clamps minimal thinking on 3.8-flash, and returns full usage metadata', async () => {
  for (const model of ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-argon']) {
    assert.equal(omitsDeprecatedSamplingParams(model), true, `${model} must strip sampling params`);
  }
  assert.equal(resolveThinkingLevel('gemini-3.8-flash', 'minimal'), 'LOW');
  assert.equal(resolveThinkingLevel('gemini-3.5-flash-lite', 'minimal'), 'MINIMAL');

  const prevFetch = globalThis.fetch;
  const captured: Array<{
    model: string;
    hasTemp: boolean;
    hasTopP: boolean;
    hasTopK: boolean;
    hasResponseJsonSchema: boolean;
    hasResponseSchema: boolean;
    thinkingLevel: unknown;
  }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const model = url.match(/models\/([^:]+):generateContent/)?.[1] ?? 'unknown';
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      generationConfig?: Record<string, unknown> & { thinkingConfig?: { thinkingLevel?: unknown } };
    };
    const cfg = body.generationConfig ?? {};
    captured.push({
      model,
      hasTemp: 'temperature' in cfg,
      hasTopP: 'topP' in cfg,
      hasTopK: 'topK' in cfg,
      hasResponseJsonSchema: 'responseJsonSchema' in cfg,
      hasResponseSchema: 'responseSchema' in cfg,
      thinkingLevel: cfg.thinkingConfig?.thinkingLevel,
    });
    return new Response(
      JSON.stringify({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'OK' }] } }],
        modelVersion: `${model}-001`,
        usageMetadata: {
          promptTokenCount: 120,
          candidatesTokenCount: 45,
          thoughtsTokenCount: 12,
          cachedContentTokenCount: 30,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res1 = await callGeminiRest({
      model: 'gemini-3.5-flash-lite',
      apiKey: 'fake-key',
      parts: [{ text: 'ping' }],
      timeoutMs: 2000,
      temperature: 0.3,
      topP: 0.9,
      topK: 40,
      thinkingLevel: 'minimal',
      responseJsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    });
    assert.equal(res1.finishReason, 'STOP');
    assert.equal(res1.modelVersion, 'gemini-3.5-flash-lite-001');
    assert.deepEqual(res1.usageMetadata, {
      promptTokenCount: 120,
      candidatesTokenCount: 45,
      thoughtsTokenCount: 12,
      cachedContentTokenCount: 30,
    });

    await callGeminiRest({
      model: 'gemini-3.1-flash-lite',
      apiKey: 'fake-key',
      parts: [{ text: 'ping' }],
      timeoutMs: 2000,
      temperature: 0.5,
      topP: 0.8,
      topK: 20,
      responseSchema: { type: 'OBJECT', properties: {} },
    });

    await callGeminiRest({
      model: 'gemini-3.8-flash',
      apiKey: 'fake-key',
      parts: [{ text: 'ping' }],
      timeoutMs: 2000,
      temperature: 0.2,
      topP: 0.9,
      topK: 10,
      thinkingLevel: 'minimal',
    });

    assert.deepEqual(captured, [
      {
        model: 'gemini-3.5-flash-lite',
        hasTemp: false,
        hasTopP: false,
        hasTopK: false,
        hasResponseJsonSchema: true,
        hasResponseSchema: false,
        thinkingLevel: 'MINIMAL',
      },
      {
        model: 'gemini-3.1-flash-lite',
        hasTemp: false,
        hasTopP: false,
        hasTopK: false,
        hasResponseJsonSchema: false,
        hasResponseSchema: true,
        thinkingLevel: undefined,
      },
      {
        model: 'gemini-3.8-flash',
        hasTemp: false,
        hasTopP: false,
        hasTopK: false,
        hasResponseJsonSchema: false,
        hasResponseSchema: false,
        thinkingLevel: 'LOW',
      },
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

test('runWithAiModelAndKeyRotation uses REST x-goog-api-key, fast-skips 404 with 0 key retries, and falls through to pinned fallback', async () => {
  const prevKeys = process.env.GEMINI_API_KEYS;
  const prevRotation = process.env.AI_ALLOW_KEY_ROTATION;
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
  delete process.env.AI_ALLOW_KEY_ROTATION;
  _resetKeyResolverForTesting();
  clearAiPlatformConfigCache();

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, headerKey: headers.get('x-goog-api-key') });
    assert.ok(!url.includes('key='), 'API key must not be placed in query string');

    if (url.includes('gemini-3.5-flash-lite:')) {
      return new Response(
        JSON.stringify({
          error: { code: 404, status: 'NOT_FOUND', message: 'no longer available to new users' },
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('gemini-3.1-flash-lite:')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [{ text: JSON.stringify({ answer: 'ok-from-fallback' }) }],
              },
            },
          ],
          modelVersion: 'gemini-3.1-flash-lite-001',
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 0, cachedContentTokenCount: 0 },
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
    assert.equal(res.model, 'gemini-3.1-flash-lite');
    assert.equal(res.response.output?.answer, 'ok-from-fallback');
    assert.equal(res.finishReason, 'STOP');
    assert.equal(res.modelVersion, 'gemini-3.1-flash-lite-001');
    assert.equal(res.usageMetadata?.promptTokenCount, 10);
    // Dead 404 model must only be called ONCE (0 retries on extra keys).
    const callsTo404 = calls.filter((c) => c.url.includes('gemini-3.5-flash-lite:'));
    assert.equal(callsTo404.length, 1);
    assert.equal(calls[0].headerKey, 'test-key-alpha');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevDb === undefined) delete g.__firebaseDb;
    else g.__firebaseDb = prevDb;
    _resetKeyResolverForTesting();
    clearAiPlatformConfigCache();
    if (prevKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevKeys;
    if (prevRotation === undefined) delete process.env.AI_ALLOW_KEY_ROTATION;
    else process.env.AI_ALLOW_KEY_ROTATION = prevRotation;
  }
});

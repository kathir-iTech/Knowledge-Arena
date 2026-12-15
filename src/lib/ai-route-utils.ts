import { NextResponse } from 'next/server';

export interface AiRouteErrorOptions {
  rateLimitCode: string;
  rateLimitMessage: string;
  timeoutMessage: string;
}

/** Maps standardized Genkit/key-resolver error codes to HTTP responses across AI routes. */
export function mapAiRouteError(err: string, opts: AiRouteErrorOptions): NextResponse {
  if (err.includes('AI_DISABLED')) {
    return NextResponse.json(
      { error: 'AI features are currently disabled by an administrator.' },
      { status: 403 }
    );
  }
  if (err === 'UNAUTHORIZED') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (err.includes('GEMINI_API_KEY_MISSING')) {
    return NextResponse.json(
      {
        error: 'Gemini AI API key is not configured on the server.',
        code: 'GEMINI_API_KEY_MISSING',
      },
      { status: 503 }
    );
  }
  if (err === opts.rateLimitCode) {
    return NextResponse.json(
      { error: opts.rateLimitMessage, retryAfter: 60 },
      { status: 429, headers: { 'Retry-After': '60', 'X-RateLimit-Remaining': '0' } }
    );
  }
  if (
    err.includes('GEMINI_QUOTA_EXCEEDED') ||
    err.includes('ALL_GEMINI_KEYS_EXHAUSTED') ||
    err.includes('quota_exceeded')
  ) {
    const match = err.match(/retry after ~?(\d+)s/i);
    const retryAfter = match ? parseInt(match[1], 10) : 60;
    return NextResponse.json(
      {
        error: 'AI quota exhausted. Please wait a few minutes before retrying.',
        retryAfter,
      },
      {
        status: 429,
        headers: { 'Retry-After': String(retryAfter), 'X-RateLimit-Remaining': '0' },
      }
    );
  }
  if (err.includes('TIMEOUT') || err.includes('timed out')) {
    return NextResponse.json({ error: opts.timeoutMessage }, { status: 504 });
  }
  return NextResponse.json({ error: err }, { status: 500 });
}

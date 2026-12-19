'use client';

import React, { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { useFirebase } from '@/firebase';
import { useAuth } from '@/hooks/useAuth';
import { MathText } from '@/components/quiz/MathFormula';
import { cn } from '@/lib/utils';
import {
  Languages,
  Loader2,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  Key,
  Clock,
  RefreshCw,
} from 'lucide-react';

export const QUICK_TARGET_LANGUAGES = [
  { code: 'ta', label: 'Tamil' },
  { code: 'hi', label: 'Hindi' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'ja', label: 'Japanese' },
  { code: 'ar', label: 'Arabic' },
] as const;

const LANG_TAG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/;
const RTL_LANG_PREFIXES = new Set(['ar', 'he', 'fa', 'ur']);

export interface QuestionTranslatorProps {
  questionId: string;
  text: string;
  options?: string[];
  className?: string;
  compact?: boolean;
  onClose?: () => void;
}

interface TranslationResult {
  translated: string;
  translatedOptions?: string[];
  cached: boolean;
  hash: string;
  targetLang: string;
  model?: string;
}

interface TranslationErrorState {
  status: number;
  title: string;
  message: string;
  kind: 'missing_key' | 'ai_disabled' | 'rate_limit' | 'origin' | 'auth' | 'validation' | 'generic';
  retryAfter?: number;
}

function stableShortHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function isRtlLanguage(tag: string): boolean {
  const base = tag.toLowerCase().split('-')[0];
  return RTL_LANG_PREFIXES.has(base);
}

function formatLanguageLabel(tag: string): string {
  const normalized = tag.trim().toLowerCase();
  const quick = QUICK_TARGET_LANGUAGES.find((item) => item.code === normalized);
  return quick ? `${quick.label} (${quick.code})` : normalized.toUpperCase();
}

export function QuestionTranslator({
  questionId,
  text,
  options,
  className,
  compact = false,
  onClose,
}: QuestionTranslatorProps) {
  const { auth } = useFirebase();
  const { user } = useAuth();

  const [selectedLang, setSelectedLang] = useState<string>('ta');
  const [customLang, setCustomLang] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [activeLang, setActiveLang] = useState<string | null>(null);
  const [cache, setCache] = useState<Record<string, TranslationResult>>({});
  const [errorState, setErrorState] = useState<TranslationErrorState | null>(null);

  const safeQuestionId = useMemo(() => {
    const trimmed = questionId.trim();
    return (trimmed || `q-${stableShortHash(text)}`).slice(0, 128);
  }, [questionId, text]);

  const safeText = useMemo(() => text.trim(), [text]);

  const safeOptions = useMemo(() => {
    if (!Array.isArray(options) || options.length === 0) return undefined;
    const cleaned = options.map((opt) => opt.trim()).filter((opt) => opt.length > 0);
    if (cleaned.length === 0 || cleaned.length > 10) return undefined;
    if (cleaned.some((opt) => opt.length > 300)) return undefined;
    return cleaned;
  }, [options]);

  const contentSignature = useMemo(
    () => `${safeQuestionId}::${safeText}::${(safeOptions ?? []).join('\u0000')}`,
    [safeQuestionId, safeText, safeOptions],
  );

  const activeResult = activeLang ? cache[`${contentSignature}::${activeLang}`] ?? null : null;

  const translateTo = async (rawLang: string) => {
    const targetLang = rawLang.trim().toLowerCase();
    setSelectedLang(targetLang);

    if (!LANG_TAG_RE.test(targetLang)) {
      setErrorState({
        status: 400,
        title: 'Invalid Language Tag',
        message: 'Enter a valid language code such as ta, hi, es, fr, de, ja, ar, or pt-br.',
        kind: 'validation',
      });
      return;
    }

    if (!safeText || safeText.length > 2000) {
      setErrorState({
        status: 400,
        title: 'Question Cannot Be Translated',
        message: safeText
          ? 'Question text exceeds the 2,000-character translation limit.'
          : 'Add question text before requesting a translation.',
        kind: 'validation',
      });
      return;
    }

    const memoryKey = `${contentSignature}::${targetLang}`;
    if (cache[memoryKey]) {
      setErrorState(null);
      setActiveLang(targetLang);
      return;
    }

    if (!auth.currentUser) {
      setErrorState({
        status: 401,
        title: 'Sign In Required',
        message: 'Sign in as a Commander or Executive to translate questions.',
        kind: 'auth',
      });
      return;
    }

    setLoading(true);
    setErrorState(null);

    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/quiz/translate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          questionId: safeQuestionId,
          text: safeText,
          ...(safeOptions ? { options: safeOptions } : {}),
          targetLang,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

      if (!res.ok) {
        const errMsg = typeof data.error === 'string' ? data.error : 'Translation request failed.';
        const errCode = typeof data.code === 'string' ? data.code : '';
        const retryAfter = typeof data.retryAfter === 'number' ? data.retryAfter : undefined;

        if (res.status === 503 || errCode === 'GEMINI_API_KEY_MISSING') {
          setErrorState({
            status: 503,
            title: 'Gemini API Key Missing',
            message:
              'Configure GEMINI_API_KEYS or GOOGLE_GENERATIVE_AI_API_KEY in .env.local or deployment environment variables to translate questions.',
            kind: 'missing_key',
          });
          return;
        }

        if (res.status === 403) {
          if (/origin/i.test(errMsg)) {
            setErrorState({
              status: 403,
              title: 'Origin Not Authorized',
              message:
                'This request came from an untrusted origin. Verify ALLOWED_APP_ORIGINS in your deployment configuration.',
              kind: 'origin',
            });
          } else {
            setErrorState({
              status: 403,
              title: 'AI Features Disabled',
              message:
                'AI translation is currently disabled by an Executive administrator in Executive Settings.',
              kind: 'ai_disabled',
            });
          }
          return;
        }

        if (res.status === 429) {
          setErrorState({
            status: 429,
            title: 'Rate Limit or Quota Reached',
            message: retryAfter
              ? `Translation quota/rate limit reached. Wait about ${retryAfter}s before retrying.`
              : 'Translation quota or rate limit reached. Please wait a minute before retrying.',
            kind: 'rate_limit',
            retryAfter,
          });
          return;
        }

        if (res.status === 401) {
          setErrorState({
            status: 401,
            title: 'Unauthorized',
            message: 'Only Commanders and Executives can translate quiz questions.',
            kind: 'auth',
          });
          return;
        }

        setErrorState({
          status: res.status,
          title: 'Translation Unavailable',
          message: errMsg,
          kind: 'generic',
        });
        return;
      }

      const translated = typeof data.translated === 'string' ? data.translated.trim() : '';
      if (!translated) {
        setErrorState({
          status: 502,
          title: 'Empty Translation',
          message: 'The translation service returned empty content. Please retry.',
          kind: 'generic',
        });
        return;
      }

      const translatedOptions = Array.isArray(data.translatedOptions)
        ? data.translatedOptions.map((item) => String(item))
        : undefined;

      const result: TranslationResult = {
        translated,
        translatedOptions,
        cached: Boolean(data.cached),
        hash: typeof data.hash === 'string' ? data.hash : '',
        targetLang: typeof data.targetLang === 'string' ? data.targetLang : targetLang,
        model: typeof data.model === 'string' ? data.model : undefined,
      };

      setCache((prev) => ({
        ...prev,
        [memoryKey]: result,
      }));
      setActiveLang(targetLang);
    } catch {
      setErrorState({
        status: 0,
        title: 'Network Error',
        message: 'Could not reach the translation service. Check your connection and retry.',
        kind: 'generic',
      });
    } finally {
      setLoading(false);
    }
  };

  const handleCustomTranslate = () => {
    const candidate = (customLang.trim() || selectedLang).toLowerCase();
    void translateTo(candidate);
  };

  return (
    <div
      className={cn(
        'rounded-[12px] border border-border/60 bg-muted/20 space-y-3',
        compact ? 'p-3' : 'p-4',
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-[8px] bg-primary/10 flex items-center justify-center shrink-0">
            <Languages className="w-3.5 h-3.5 text-primary" />
          </div>
          <div>
            <p className="text-xs font-semibold tracking-tight">Question Translator</p>
            <p className="text-[11px] text-muted-foreground">
              Preview-only translation · source question stays untouched
            </p>
          </div>
        </div>
        {onClose && (
          <Button type="button" variant="ghost" size="sm" onClick={onClose} className="h-7 px-2 text-xs">
            Hide
          </Button>
        )}
      </div>

      {/* Quick Target Languages */}
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick target languages">
        {QUICK_TARGET_LANGUAGES.map((lang) => {
          const isSelected = selectedLang === lang.code;
          const isCachedInMemory = Boolean(cache[`${contentSignature}::${lang.code}`]);
          return (
            <button
              key={lang.code}
              type="button"
              disabled={loading}
              onClick={() => void translateTo(lang.code)}
              aria-pressed={isSelected}
              className={cn(
                'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                isSelected
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border/60 bg-background hover:bg-muted/60 text-foreground',
              )}
            >
              <span className="font-mono uppercase text-[10px] opacity-80">{lang.code}</span>
              <span>{lang.label}</span>
              {isCachedInMemory && (
                <CheckCircle2 className="w-3 h-3 text-success shrink-0" aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>

      {/* Custom language tag input */}
      <div className="flex flex-col sm:flex-row gap-2">
        <Input
          value={customLang}
          onChange={(e) => setCustomLang(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleCustomTranslate();
            }
          }}
          placeholder="Custom tag (e.g. pt-br, ko, zh)"
          maxLength={16}
          disabled={loading}
          aria-label="Custom target language code"
          className="h-9 text-xs sm:flex-1 bg-background"
        />
        <Button
          type="button"
          size="sm"
          onClick={handleCustomTranslate}
          disabled={loading || !user}
          className="h-9 shrink-0"
        >
          {loading ? (
            <>
              <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
              Translating...
            </>
          ) : (
            <>
              <Languages className="w-3.5 h-3.5 mr-1.5" />
              Translate
            </>
          )}
        </Button>
      </div>

      {/* Error / Guidance Banner */}
      {errorState && (
        <div
          role="alert"
          className={cn(
            'rounded-[10px] border p-3 text-xs space-y-1.5',
            errorState.kind === 'missing_key'
              ? 'bg-destructive/5 border-destructive/20 text-destructive'
              : errorState.kind === 'ai_disabled' || errorState.kind === 'rate_limit'
                ? 'bg-warning/10 border-warning/30 text-foreground'
                : 'bg-destructive/5 border-destructive/20 text-destructive',
          )}
        >
          <div className="flex items-start gap-2">
            {errorState.kind === 'missing_key' ? (
              <Key className="w-4 h-4 shrink-0 mt-0.5 text-destructive" />
            ) : errorState.kind === 'rate_limit' ? (
              <Clock className="w-4 h-4 shrink-0 mt-0.5 text-warning" />
            ) : (
              <AlertCircle
                className={cn(
                  'w-4 h-4 shrink-0 mt-0.5',
                  errorState.kind === 'ai_disabled' ? 'text-warning' : 'text-destructive',
                )}
              />
            )}
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-semibold">{errorState.title}</p>
              <p className="text-muted-foreground leading-relaxed">{errorState.message}</p>
            </div>
            {(errorState.kind === 'rate_limit' || errorState.kind === 'generic') && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2 text-[11px] shrink-0"
                disabled={loading}
                onClick={() => void translateTo(customLang.trim() || selectedLang)}
              >
                <RefreshCw className="w-3 h-3 mr-1" />
                Retry
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Translated Result */}
      {activeResult && !loading && (
        <div
          dir={isRtlLanguage(activeResult.targetLang) ? 'rtl' : 'auto'}
          className="rounded-[10px] border border-primary/20 bg-card p-3 sm:p-4 space-y-3 animate-in"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 pb-2" dir="ltr">
            <div className="flex items-center gap-1.5 flex-wrap">
              <Badge variant="outline" className="text-[10px] h-5">
                {formatLanguageLabel(activeResult.targetLang)}
              </Badge>
              {activeResult.cached ? (
                <Badge variant="secondary" className="text-[10px] h-5 gap-1">
                  <CheckCircle2 className="w-3 h-3 text-success" />
                  Cached
                </Badge>
              ) : (
                <Badge variant="default" className="text-[10px] h-5 gap-1">
                  <Sparkles className="w-3 h-3" />
                  Gemini
                </Badge>
              )}
              {activeResult.model && !activeResult.cached && (
                <span className="text-[10px] font-mono text-muted-foreground">{activeResult.model}</span>
              )}
            </div>
            <span className="text-[10px] text-muted-foreground">Read-only preview</span>
          </div>

          <div className="text-sm sm:text-base font-medium leading-snug text-foreground">
            <MathText text={activeResult.translated} />
          </div>

          {activeResult.translatedOptions && activeResult.translatedOptions.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {activeResult.translatedOptions.map((opt, idx) => (
                <div
                  key={idx}
                  className="flex items-start gap-2 rounded-lg border border-border/50 bg-muted/20 p-2.5 text-xs sm:text-sm"
                >
                  <span className="shrink-0 w-5 h-5 rounded bg-primary/10 text-primary font-mono font-bold text-[11px] flex items-center justify-center" dir="ltr">
                    {String.fromCharCode(65 + idx)}
                  </span>
                  <span className="flex-1 leading-snug">
                    <MathText text={opt} />
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

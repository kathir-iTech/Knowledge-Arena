'use client';

import React, { useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { useToast } from '@/hooks/use-toast';
import { useFirebase } from '@/firebase';
import { useAuth } from '@/hooks/useAuth';
import { useAiReadinessStatus } from '@/hooks/useAiReadinessStatus';
import { Sparkles, Send, Loader2, Lightbulb, Copy, Check, Wand2, MessageSquare, Undo2, Redo2, AlertCircle, ExternalLink } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { MathText } from '@/components/quiz/MathFormula';

export interface CopilotQuestion {
  text: string;
  options: string[];
  correctAnswerIndex: number;
  explanation: string;
}

interface AICopilotProps {
  titleContext?: string;
  questionContext?: string;
  domain?: string;
  difficulty?: 'easy' | 'moderate' | 'hard';
  onApplyQuestion?: (q: CopilotQuestion) => void;
  className?: string;
  compact?: boolean;
}

interface CopilotHistoryEntry {
  userMessage: string;
  suggestion: string;
  generatedQuestion: CopilotQuestion | null;
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function AICopilot({ titleContext, questionContext, domain: domainProp, difficulty: difficultyProp, onApplyQuestion, className, compact }: AICopilotProps) {
  const { auth } = useFirebase();
  const { user } = useAuth();
  const { toast } = useToast();
  const [message, setMessage] = useState('');
  const [domain, setDomain] = useState(domainProp || '');
  const [difficulty, setDifficulty] = useState<'easy' | 'moderate' | 'hard' | ''>(difficultyProp || '');
  const [loading, setLoading] = useState(false);
  const [aiStatus, setAiStatus] = useAiReadinessStatus(auth, user?.id);
  const [result, setResult] = useState<{ suggestion: string; generatedQuestion: CopilotQuestion | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(!compact);
  // Phase 2: local generation stack (undo/redo) — pure client state, no server change.
  const [generationStack, setGenerationStack] = useState<CopilotHistoryEntry[]>([]);
  const [stackIndex, setStackIndex] = useState(-1);

  const isSignedIn = Boolean(auth.currentUser);
  const isMissingKey = isSignedIn && aiStatus === 'missing_key';
  const isAiDisabled = isSignedIn && aiStatus === 'ai_disabled';
  const isUnavailable = isMissingKey || isAiDisabled;
  const isProbing = isSignedIn && aiStatus === null;
  const isInputDisabled = loading || !isSignedIn || isProbing || isUnavailable;

  const handleAsk = async () => {
    const trimmed = message.trim();
    if (!trimmed) {
      toast({ variant: 'warning', title: 'Enter a message', description: 'Ask the Copilot how to improve or generate a question.' });
      return;
    }
    if (!auth.currentUser) {
      toast({ variant: 'destructive', title: 'Not signed in', description: 'Please sign in again.' });
      return;
    }
    setLoading(true);
    setResult(null);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/copilot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          userMessage: trimmed,
          questionContext: questionContext || undefined,
          titleContext: titleContext || undefined,
          domain: domain.trim() || undefined,
          difficulty: difficulty || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 503 || data.code === 'GEMINI_API_KEY_MISSING') {
          setAiStatus('missing_key');
        } else if (res.status === 403 || data.code === 'AI_DISABLED') {
          setAiStatus('ai_disabled');
        }
        throw new Error(data.error || 'Copilot failed');
      }
      const entry: CopilotHistoryEntry = {
        userMessage: trimmed,
        suggestion: data.suggestion,
        generatedQuestion: data.generatedQuestion,
      };
      // Push onto local generation stack and point at the newest entry.
      // (Ask is disabled while loading, so render-captured stack state is fresh here.)
      const baseStack =
        stackIndex >= 0 && stackIndex < generationStack.length - 1
          ? generationStack.slice(0, stackIndex + 1)
          : generationStack;
      const nextStack = [...baseStack, entry];
      setGenerationStack(nextStack);
      setStackIndex(nextStack.length - 1);
      setResult({ suggestion: data.suggestion, generatedQuestion: data.generatedQuestion });
      toast({ title: 'Copilot responded', description: data.suggestion?.slice(0, 80) || 'Suggestion ready.' });
    } catch (e) {
      toast({ variant: 'destructive', title: 'Copilot error', description: e instanceof Error ? e.message : 'Unknown error' });
    } finally {
      setLoading(false);
    }
  };

  const handleUndo = () => {
    if (stackIndex <= 0) return;
    const next = stackIndex - 1;
    setStackIndex(next);
    const entry = generationStack[next];
    if (entry) setResult({ suggestion: entry.suggestion, generatedQuestion: entry.generatedQuestion });
  };

  const handleRedo = () => {
    if (stackIndex < 0 || stackIndex >= generationStack.length - 1) return;
    const next = stackIndex + 1;
    setStackIndex(next);
    const entry = generationStack[next];
    if (entry) setResult({ suggestion: entry.suggestion, generatedQuestion: entry.generatedQuestion });
  };

  // Token estimate (client-side heuristic: ~1 token per 4 chars).
  const tokenEstimate =
    estimateTokens(message) +
    estimateTokens(result?.suggestion || '') +
    estimateTokens(result?.generatedQuestion ? JSON.stringify(result.generatedQuestion) : '') +
    estimateTokens(questionContext || '');

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
      toast({ title: 'Copied' });
    } catch {
      toast({ variant: 'destructive', title: 'Copy failed' });
    }
  };

  if (compact && !expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className={cn('group flex items-center gap-2 w-full p-3 rounded-[12px] border border-primary/20 bg-primary/5 hover:bg-primary/10 transition-colors text-sm font-medium', className)}
      >
        <Sparkles className="w-4 h-4 text-primary" />
        Need help writing a question? Ask the Copilot
        <span className="ml-auto text-xs text-muted-foreground group-hover:text-primary">Open →</span>
      </button>
    );
  }

  return (
    <Card className={cn('border-primary/20 bg-gradient-to-br from-primary/[0.04] to-transparent', className)}>
      <CardHeader className="pb-3">
        <CardTitle className="text-sm flex items-center gap-2">
          <div className="w-7 h-7 rounded-[8px] bg-primary/10 flex items-center justify-center">
            <Sparkles className="w-3.5 h-3.5 text-primary" />
          </div>
          AI Copilot
          <Badge variant="outline" className="text-[10px] ml-auto">Gemini AI</Badge>
          {compact && (
            <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5 text-xs" onClick={() => setExpanded(false)}>
              Minimize
            </Button>
          )}
        </CardTitle>
        <p className="text-xs text-muted-foreground leading-relaxed">
          Generate fresh questions or refine wording, options, and explanations for your arena.
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        {questionContext && (
          <div className="p-2.5 rounded-[10px] bg-muted/30 border border-border/40">
            <p className="text-[11px] font-medium text-muted-foreground flex items-center gap-1.5">
              <MessageSquare className="w-3 h-3" /> Current question context
            </p>
            <p className="text-xs mt-1 line-clamp-3 text-foreground/80">{questionContext}</p>
          </div>
        )}
        <div className="space-y-2">
          <Textarea
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="E.g. 'Rephrase this to be more challenging' or 'Generate a question about photosynthesis'"
            className="min-h-[72px] text-sm"
            disabled={isInputDisabled}
          />
          {/* Phase 2: domain + difficulty few-shot templating controls */}
          <div className="flex gap-2">
            <Input
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="Domain (e.g. Biology)"
              maxLength={80}
              className="h-8 text-xs flex-1"
              disabled={isInputDisabled}
              aria-label="Copilot domain"
            />
            <select
              value={difficulty}
              onChange={(e) => setDifficulty(e.target.value as 'easy' | 'moderate' | 'hard' | '')}
              className="h-8 text-xs rounded-md border border-input bg-background px-2"
              disabled={isInputDisabled}
              aria-label="Copilot difficulty"
            >
              <option value="">Auto difficulty</option>
              <option value="easy">Easy</option>
              <option value="moderate">Moderate</option>
              <option value="hard">Hard</option>
            </select>
          </div>
          <div className="flex gap-2">
            <Button type="button" onClick={handleAsk} disabled={isInputDisabled || !message.trim()} size="sm" className="flex-1">
              {loading ? <Loader2 className="w-3.5 h-3.5 mr-2 animate-spin" /> : <Send className="w-3.5 h-3.5 mr-2" />}
              {loading ? 'Asking Copilot...' : isUnavailable ? 'Copilot Disabled' : 'Ask Copilot'}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setMessage('')} disabled={isInputDisabled || !message}>
              Clear
            </Button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {['Make it harder', 'Suggest 4 options', 'Simplify wording', 'Add explanation'].map((s) => (
              <button
                key={s}
                type="button"
                disabled={isInputDisabled}
                onClick={() => setMessage(s)}
                className="min-h-9 text-xs px-3 py-1.5 rounded-full border border-border bg-background hover:bg-muted transition-colors disabled:opacity-50 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                {s}
              </button>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground" aria-live="polite">
            ~{estimateTokens(message) + estimateTokens(questionContext || '')} tokens · rate limit 10/min
          </p>
        </div>

        {loading && (
          <div className="space-y-2 pt-2 border-t border-border/40">
            <div className="flex items-start gap-2 p-3 rounded-[10px] bg-primary/5 border border-primary/15">
              <div className="w-4 h-4 rounded bg-primary/20 animate-pulse mt-0.5 shrink-0" />
              <div className="space-y-2 flex-1">
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-3 w-3/4" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            </div>
          </div>
        )}

        {result && (
          <div className="space-y-3 pt-2 border-t border-border/40">
            {/* Phase 2: local generation stack undo/redo + token estimate */}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-9 px-2.5 text-xs"
                onClick={handleUndo}
                disabled={stackIndex <= 0 || loading}
                aria-label="Undo Copilot suggestion"
              >
                <Undo2 className="w-3 h-3 mr-1" /> Undo
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-9 px-2.5 text-xs"
                onClick={handleRedo}
                disabled={stackIndex < 0 || stackIndex >= generationStack.length - 1 || loading}
                aria-label="Redo Copilot suggestion"
              >
                <Redo2 className="w-3 h-3 mr-1" /> Redo
              </Button>
              <span className="text-[11px] text-muted-foreground ml-auto">
                {generationStack.length > 0 ? `${stackIndex + 1}/${generationStack.length}` : 'No history'} · ~{tokenEstimate} tokens
              </span>
            </div>
            <div className="flex items-start gap-2 p-3 rounded-[10px] bg-primary/5 border border-primary/15">
              <Lightbulb className="w-4 h-4 text-primary mt-0.5 shrink-0" />
              <p className="text-sm leading-relaxed">{result.suggestion}</p>
              <Button type="button" variant="ghost" size="icon" className="h-9 w-9 shrink-0" onClick={() => handleCopy(result.suggestion)} aria-label="Copy suggestion">
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              </Button>
            </div>
            {result.generatedQuestion && (
              <div className="p-3 rounded-[10px] bg-background border border-border/50 space-y-2">
                <p className="text-xs font-semibold text-primary flex items-center gap-1.5">
                  <Wand2 className="w-3 h-3" /> Suggested Question
                </p>
                <p className="text-sm font-medium leading-relaxed"><MathText text={result.generatedQuestion.text} /></p>
                <div className="grid grid-cols-1 gap-1.5">
                  {result.generatedQuestion.options.map((opt, i) => (
                    <div
                      key={i}
                      className={cn(
                        'flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] border text-xs',
                        i === result.generatedQuestion!.correctAnswerIndex
                          ? 'bg-success/10 border-success/30 text-success'
                          : 'bg-muted/30 border-border/40'
                      )}
                    >
                      <span className="font-mono font-bold">{String.fromCharCode(65 + i)}</span>
                      <span className="flex-1"><MathText text={opt} /></span>
                      {i === result.generatedQuestion!.correctAnswerIndex && <Badge variant="outline" className="text-[10px] h-4 border-success/40 text-success">Correct</Badge>}
                    </div>
                  ))}
                </div>
                {result.generatedQuestion.explanation && (
                  <p className="text-xs text-muted-foreground italic bg-muted/20 p-2 rounded-[8px]"><MathText text={result.generatedQuestion.explanation} /></p>
                )}
                <div className="flex gap-2">
                  {onApplyQuestion && (
                    <Button type="button" size="sm" onClick={() => onApplyQuestion(result.generatedQuestion!)} className="flex-1">
                      <Wand2 className="w-3.5 h-3.5 mr-1.5" /> Use this question
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="outline" onClick={() => handleCopy(JSON.stringify(result.generatedQuestion, null, 2))}>
                    <Copy className="w-3.5 h-3.5 mr-1.5" /> Copy JSON
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {!isSignedIn && (
          <p className="text-[11px] text-muted-foreground">Sign in as Commander to use the Copilot (Gemini free-tier).</p>
        )}
        {isAiDisabled && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-[10px] border border-warning/30 bg-warning/10 p-3 text-xs text-foreground"
          >
            <AlertCircle className="w-4 h-4 text-warning shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <p className="font-medium">AI Copilot disabled</p>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                AI features are disabled by an Executive administrator in Settings.
              </p>
            </div>
          </div>
        )}
        {isMissingKey && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-[10px] border border-warning/30 bg-warning/10 p-3 text-xs text-foreground"
          >
            <AlertCircle className="w-4 h-4 text-warning shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <p className="font-medium">Gemini API key missing on server</p>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                Configure <span className="font-mono">GEMINI_API_KEYS</span> or{' '}
                <span className="font-mono">GOOGLE_GENERATIVE_AI_API_KEY</span> in your deployment environment to enable AI Copilot.
              </p>
              <a
                href="https://aistudio.google.com/app/apikey"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
              >
                Create Gemini API key <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </a>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

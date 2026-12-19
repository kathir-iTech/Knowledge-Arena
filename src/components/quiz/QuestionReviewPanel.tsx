"use client";

import React, { useState, useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Trash2, Edit3, ChevronDown, ChevronUp, Save, X, Sparkles, CheckCircle2, AlertTriangle, Loader2, RefreshCw, ArrowUp, ArrowDown, GripVertical, Wand2, History, RotateCcw, Languages } from 'lucide-react';
import { cn } from '@/lib/utils';
import { v4 as uuidv4 } from 'uuid';
import { useAuth } from '@/hooks/useAuth';
import { useFirebase } from '@/firebase';
import { useToast } from '@/hooks/use-toast';
import { useRouter } from 'next/navigation';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogAction, AlertDialogCancel } from '@/components/ui/alert-dialog';
import { arenaCreationService } from '@/services/arena-creation.service';
import { validateQuiz, type QuizValidationIssue } from '@/lib/quiz-validator';
import { AdvancedScoringSection, DEFAULT_ADVANCED_SCORING, toScoringConfig } from '@/components/quiz/AdvancedScoringSection';
import { AdvancedGovernanceSection, DEFAULT_ADVANCED_GOVERNANCE, toGovernanceConfig } from '@/components/quiz/AdvancedGovernanceSection';
import { MathText } from '@/components/quiz/MathFormula';
import { QuestionTranslator } from '@/components/quiz/QuestionTranslator';

interface Question {
  id: string;
  text: string;
  options: string[];
  correctAnswerIndex: number;
  explanation: string;
  timer: number;
}

interface GeneratedQuestion {
  text: string;
  options: string[];
  correctAnswerIndex: number;
  explanation: string;
}

interface QuestionReviewPanelProps {
  initialQuestions: GeneratedQuestion[];
  difficulty: string;
  onRegenerate: () => void;
  onEditSettings: () => void;
  onRegenerateQuestion?: (index: number) => void;
  onArenaCreated?: () => void;
}

function LatexText({ text }: { text: string }) {
  return <MathText text={text} />;
}

interface QuestionRevision {
  id: string;
  label: string;
  createdAt: number;
  questions: Question[];
}

function summarizeDiff(base: Question[], current: Question[]): { added: number; modified: number; removed: number } {
  let modified = 0;
  const minLen = Math.min(base.length, current.length);
  for (let i = 0; i < minLen; i++) {
    if (
      base[i].text !== current[i].text ||
      base[i].correctAnswerIndex !== current[i].correctAnswerIndex ||
      JSON.stringify(base[i].options) !== JSON.stringify(current[i].options)
    ) {
      modified++;
    }
  }
  return {
    added: Math.max(0, current.length - base.length),
    modified,
    removed: Math.max(0, base.length - current.length),
  };
}

// Batch actions as pure text transforms (no AI calls, no schema change).
function simplifyOptionText(opt: string): string {
  return opt
    .replace(/\s+/g, ' ')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s*\[[^\]]*\]/g, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

function tuneDistractorText(opt: string, correct: string): string {
  let s = opt.replace(/\s+/g, ' ').trim();
  if (!s) return s;
  // Match trailing punctuation style of the correct answer.
  const correctEndsPunct = /[.;:!?]$/.test(correct.trim());
  if (!correctEndsPunct) s = s.replace(/[.;:!?]+$/g, '');
  // Match capitalization style of the correct answer's first letter.
  const cFirst = (correct.trim().match(/[A-Za-z]/) || [])[0];
  if (cFirst && cFirst === cFirst.toUpperCase() && /^[a-z]/.test(s)) {
    s = s.charAt(0).toUpperCase() + s.slice(1);
  }
  return s;
}

function simplifyQuestionOptions(q: Question): Question {
  return { ...q, options: q.options.map(simplifyOptionText) };
}

function tuneQuestionDistractors(q: Question): Question {
  const correct = q.options[q.correctAnswerIndex] ?? '';
  return {
    ...q,
    options: q.options.map((o, i) =>
      i === q.correctAnswerIndex ? o.replace(/\s+/g, ' ').trim() : tuneDistractorText(o, correct)
    ),
  };
}

export function QuestionReviewPanel({ initialQuestions, difficulty, onRegenerate, onEditSettings, onRegenerateQuestion, onArenaCreated }: QuestionReviewPanelProps) {
  const router = useRouter();
  const { user } = useAuth();
  const { auth } = useFirebase();
  const { toast } = useToast();
  
  const [questions, setQuestions] = useState<Question[]>(
    initialQuestions.map(q => ({
      id: uuidv4(),
      text: q.text,
      options: q.options,
      correctAnswerIndex: q.correctAnswerIndex,
      explanation: q.explanation,
      timer: 30
    }))
  );
  const [revisions, setRevisions] = useState<QuestionRevision[]>(() => [
    {
      id: uuidv4(),
      label: 'Initial AI Forge Draft',
      createdAt: Date.now(),
      questions: initialQuestions.map((q) => ({
        id: uuidv4(),
        text: q.text,
        options: [...q.options],
        correctAnswerIndex: q.correctAnswerIndex,
        explanation: q.explanation,
        timer: 30,
      })),
    },
  ]);
  const [showHistory, setShowHistory] = useState(false);

  const pushRevision = (label: string, snapshot: Question[]) => {
    setRevisions((prev) => [
      {
        id: uuidv4(),
        label,
        createdAt: Date.now(),
        questions: snapshot.map((q) => ({ ...q, options: [...q.options] })),
      },
      ...prev.slice(0, 9),
    ]);
  };

  const [validationIssues, setValidationIssues] = useState<QuizValidationIssue[]>([]);

  useEffect(() => {
    const mapped = questions.map(q => ({
      text: q.text,
      options: q.options,
      correctAnswerIndex: q.correctAnswerIndex,
      explanation: q.explanation,
    }));
    setValidationIssues(validateQuiz(mapped));
  }, [questions]);

  const prevInitialRef = useRef<GeneratedQuestion[]>(initialQuestions);
  const [regeneratingIndex, setRegeneratingIndex] = useState<number | null>(null);

  useEffect(() => {
    const prev = prevInitialRef.current;
    if (prev === initialQuestions) return;
    if (prev.length === initialQuestions.length) {
      setQuestions(prevQ => {
        let changed = false;
        const updated = prevQ.map((q, i) => {
          if (i < initialQuestions.length) {
            const oldGen = prev[i];
            const newGen = initialQuestions[i];
            if (oldGen.text !== newGen.text ||
                JSON.stringify(oldGen.options) !== JSON.stringify(newGen.options) ||
                oldGen.correctAnswerIndex !== newGen.correctAnswerIndex) {
              changed = true;
              return { ...q, text: newGen.text, options: newGen.options, correctAnswerIndex: newGen.correctAnswerIndex, explanation: newGen.explanation };
            }
          }
          return q;
        });
        if (changed) {
          pushRevision('Question Regenerated', updated);
        }
        return changed ? updated : prevQ;
      });
    } else {
      setQuestions(prevQ => {
        const nextQ = initialQuestions.map((q, idx) => ({
          id: prevQ[idx]?.id ?? uuidv4(),
          text: q.text,
          options: q.options,
          correctAnswerIndex: q.correctAnswerIndex,
          explanation: q.explanation,
          timer: prevQ[idx]?.timer ?? 30,
        }));
        pushRevision('Forge Set Updated', nextQ);
        return nextQ;
      });
    }
    prevInitialRef.current = initialQuestions;
  }, [initialQuestions]);

  const handleShuffleOptions = (id: string) => {
    setQuestions(prevQ => prevQ.map(q => {
      if (q.id !== id) return q;
      const items = q.options.map((text, i) => ({
        text,
        isCorrect: i === q.correctAnswerIndex,
        originalIndex: i,
      }));
      for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
      }
      const newCorrectIndex = items.findIndex(item => item.isCorrect);
      return { ...q, options: items.map(item => item.text), correctAnswerIndex: newCorrectIndex };
    }));
  };

  // Phase 2 batch actions (pure text transforms) + drag reorder.
  // Persistence maps array order to sort_index = i (see arena-creation
  // service), so reordering the array updates sort_index for all q_i.
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  const moveQuestion = (from: number, to: number) => {
    if (from === to) return;
    setQuestions(prevQ => {
      if (from < 0 || from >= prevQ.length || to < 0 || to >= prevQ.length) return prevQ;
      const next = [...prevQ];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };

  const handleBatchSimplify = () => {
    setQuestions(prevQ => prevQ.map(simplifyQuestionOptions));
    toast({ title: 'Options simplified', description: 'Parentheticals removed and whitespace normalized.' });
  };

  const handleBatchTuneDistractors = () => {
    setQuestions(prevQ => prevQ.map(tuneQuestionDistractors));
    toast({ title: 'Distractors tuned', description: 'Distractor casing and punctuation matched to the correct answer.' });
  };

  const handleRegenQuestion = async (index: number) => {
    if (!onRegenerateQuestion || regeneratingIndex !== null) return;
    setRegeneratingIndex(index);
    try {
      await onRegenerateQuestion(index);
    } finally {
      setRegeneratingIndex(null);
    }
  };

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<Question | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [translatingIds, setTranslatingIds] = useState<Record<string, boolean>>({});
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const submittedRef = useRef(false);

  // Modal State
  const [quizTitle, setQuizTitle] = useState('');
  const [globalTimer, setGlobalTimer] = useState(30);
  const [scoring, setScoring] = useState<typeof DEFAULT_ADVANCED_SCORING>(DEFAULT_ADVANCED_SCORING);
  const [governance, setGovernance] = useState<typeof DEFAULT_ADVANCED_GOVERNANCE>(DEFAULT_ADVANCED_GOVERNANCE);

  const handleDelete = (id: string) => {
    setDeleteConfirmId(id);
  };

  const confirmDelete = () => {
    if (deleteConfirmId) {
      setQuestions(prev => prev.filter(q => q.id !== deleteConfirmId));
      setDeleteConfirmId(null);
    }
  };

  const startEditing = (q: Question) => {
    setEditingId(q.id);
    setEditForm({ ...q });
  };

  const cancelEditing = () => {
    setEditingId(null);
    setEditForm(null);
  };

  const saveEditing = () => {
    if (!editForm) return;
    const nextQ = questions.map(q => q.id === editForm.id ? editForm : q);
    pushRevision(`Edited Q${questions.findIndex(q => q.id === editForm.id) + 1}`, nextQ);
    setQuestions(nextQ);
    setEditingId(null);
    setEditForm(null);
  };

  const handleCreateRoom = async () => {
    if (!user || !quizTitle) return;
    if (submittedRef.current) return;
    if (user.role !== 'commander' && user.role !== 'executive') {
        toast({ variant: 'destructive', title: "Arena Error", description: "Only Commanders and Executives can create arenas." });
        return;
    }
    if (questions.length < 3) {
        toast({ variant: 'destructive', title: "Minimum Questions", description: "At least 3 questions are required to create an arena." });
        return;
    }

    // Validate questions before saving
    const hasInvalid = validationIssues.some(i => i.severity === 'error');
    if (hasInvalid) {
        toast({ variant: 'destructive', title: "Validation Error", description: "Fix all errors before creating the arena." });
        return;
    }

    submittedRef.current = true;
    setIsSubmitting(true);

    let roomCode: string | null = null;
    try {
        roomCode = await arenaCreationService.createArenaAtomic({
          title: quizTitle,
          questions: questions.map((q) => ({
            text: q.text,
            options: q.options,
            correctAnswerIndex: q.correctAnswerIndex,
            timer: globalTimer,
          })),
          createdBy: user.id,
          scoringConfig: toScoringConfig(scoring),
          governanceConfig: toGovernanceConfig(governance),
        });
    } catch (e: unknown) {
        // Batch write failed — surface as arena error. Post-creation
        // listener/notify failures must not be shown as creation failure.
        toast({ variant: 'destructive', title: "Arena Error", description: e instanceof Error ? e.message : "Unknown error" });
        setIsSubmitting(false);
        submittedRef.current = false;
        return;
    }

    // Batch succeeded — arena is persisted. Success toast is shown before
    // any post-creation side-effects so a streaming listener rejection never
    // overwrites it with a false "Arena Error".
    setIsSubmitting(false);
    submittedRef.current = false;
    if (roomCode) {
      onArenaCreated?.();
      toast({ title: "Arena Created", description: `Room Code: ${roomCode}` });
      // Fan-out notification — best-effort, isolated from creation result.
      try {
        const token = await auth.currentUser?.getIdToken();
        if (token) {
          fetch('/api/arena/notify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ roomCode, title: quizTitle }),
          }).catch(() => {});
        }
      } catch {}
      router.push(`/battle/${roomCode}`);
    }
  };

  return (
      <div className="space-y-6 pb-40">
        {(() => {
          const globalIssues = validationIssues.filter(i => i.questionIndex === -1);
          if (!globalIssues.length) return null;
          return (
            <div className="bg-warning/5 border border-warning/20 rounded-lg p-4 flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-warning shrink-0 mt-0.5" />
              <div className="space-y-1">
                {globalIssues.map((issue, ii) => (
                  <p key={ii} className="text-sm text-warning">{issue.message}</p>
                ))}
              </div>
            </div>
          );
        })()}
        <div className="flex flex-col md:flex-row items-center justify-between p-4 bg-background border border-border/40 rounded-lg gap-4 sticky top-0 z-40 shadow-elevation-small">
        <div className="flex items-center gap-3">
          <div className="bg-primary/10 p-2 rounded-lg">
            <Sparkles className="w-5 h-5 text-primary" />
          </div>
          <div>
            <h2 className="font-headline font-bold text-lg">{questions.length} Questions Prepared</h2>
            <Badge variant="outline" className="uppercase tracking-widest text-[10px]">Level: {difficulty}</Badge>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => setShowHistory(v => !v)} className="gap-1.5">
              <History className="w-3.5 h-3.5" /> History ({revisions.length})
            </Button>
            <Button variant="ghost" size="sm" onClick={onEditSettings}>Edit Parameters</Button>
            <Button variant="outline" size="sm" onClick={onRegenerate} className="text-primary">Regenerate Questions</Button>
        </div>
      </div>

      {showHistory && (
        <div className="rounded-lg border border-border/50 bg-card p-4 space-y-2 animate-in">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
              <History className="w-3.5 h-3.5" /> Version History &amp; Diff
            </span>
            <button type="button" onClick={() => setShowHistory(false)} className="text-xs text-muted-foreground hover:text-foreground">
              Close
            </button>
          </div>
          <div className="space-y-1.5 max-h-48 overflow-y-auto">
            {revisions.map((rev, ri) => {
              const diff = summarizeDiff(rev.questions, questions);
              const totalChanges = diff.added + diff.modified + diff.removed;
              return (
                <div key={rev.id} className="flex items-center justify-between gap-3 rounded-md border border-border/30 bg-muted/20 px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <p className="font-medium truncate">{rev.label} {ri === 0 && <Badge variant="secondary" className="ml-1 text-[10px]">Latest</Badge>}</p>
                    <p className="text-[11px] text-muted-foreground">
                      {rev.questions.length} Qs · {new Date(rev.createdAt).toLocaleTimeString()} · {totalChanges === 0 ? 'Matches current' : `+${diff.added} / ~${diff.modified} / -${diff.removed}`}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={totalChanges === 0}
                    onClick={() => {
                      setQuestions(rev.questions.map((q) => ({ ...q, options: [...q.options] })));
                      toast({ title: 'Revision Restored', description: `Reverted to "${rev.label}".` });
                    }}
                    className="h-7 px-2 text-xs gap-1 shrink-0"
                  >
                    <RotateCcw className="w-3 h-3" /> Restore
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Phase 2 batch actions — pure text transforms, no AI calls */}
      <div className="flex flex-wrap items-center gap-2 p-3 bg-background border border-border/40 rounded-lg">
        <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider flex items-center gap-1.5">
          <Wand2 className="w-3.5 h-3.5" /> Batch actions
        </span>
        <Button variant="outline" size="sm" onClick={handleBatchSimplify} className="text-xs">
          Simplify options
        </Button>
        <Button variant="outline" size="sm" onClick={handleBatchTuneDistractors} className="text-xs">
          Tune distractor difficulty
        </Button>
        <span className="text-[11px] text-muted-foreground ml-auto">Drag cards or use ↑↓ to reorder (sort_index = position)</span>
      </div>

      <div className="space-y-4">
        {questions.map((q, index) => (
          <Card
            key={q.id}
            className="relative overflow-hidden group"
            draggable={editingId !== q.id}
            onDragStart={(e) => {
              setDragIndex(index);
              e.dataTransfer.effectAllowed = 'move';
            }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (dragIndex !== null && dragIndex !== index) moveQuestion(dragIndex, index);
              setDragIndex(null);
            }}
            onDragEnd={() => setDragIndex(null)}
          >
            <div className="absolute top-0 left-0 w-1 h-full bg-primary/10 group-hover:bg-primary/30 transition-colors" />
            
            {editingId === q.id && editForm ? (
              <CardContent className="pt-6 space-y-4">
                <div className="space-y-2">
                  <Label>Question Objective</Label>
                  <Textarea 
                    value={editForm.text} 
                    onChange={e => setEditForm({...editForm, text: e.target.value})} 
                  />
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {editForm.options.map((opt, i) => (
                    <div key={i} className="space-y-1">
                      <Label className="text-xs uppercase text-muted-foreground">Option {String.fromCharCode(65 + i)}</Label>
                      <Input 
                        value={opt} 
                        onChange={e => {
                          const newOpts = [...editForm.options];
                          newOpts[i] = e.target.value;
                          setEditForm({...editForm, options: newOpts});
                        }} 
                      />
                    </div>
                  ))}
                </div>
                <div className="flex flex-col md:flex-row gap-6 p-4 bg-secondary/20 rounded-lg">
                  <div className="space-y-2 flex-1">
                    <Label>Valid Solution</Label>
                    <RadioGroup 
                      value={String(editForm.correctAnswerIndex)} 
                      onValueChange={val => setEditForm({...editForm, correctAnswerIndex: parseInt(val)})}
                      className="flex gap-4"
                    >
                      {editForm.options.map((_, i) => (
                        <div key={i} className="flex items-center space-x-2">
                          <RadioGroupItem value={String(i)} id={`edit-q-${q.id}-opt-${i}`} />
                          <Label htmlFor={`edit-q-${q.id}-opt-${i}`}>{String.fromCharCode(65 + i)}</Label>
                        </div>
                      ))}
                    </RadioGroup>
                  </div>
                </div>
                <div className="flex justify-end gap-2 pt-4">
                  <Button variant="ghost" onClick={cancelEditing}><X className="mr-2 h-4 w-4" /> Cancel</Button>
                  <Button onClick={saveEditing}><Save className="mr-2 h-4 w-4" /> Commit Changes</Button>
                </div>
              </CardContent>
            ) : (
              <>
                <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <span
                      className="cursor-grab text-muted-foreground hover:text-primary shrink-0"
                      title="Drag to reorder"
                      aria-label={`Drag to reorder question ${index + 1}`}
                    >
                      <GripVertical className="w-4 h-4" />
                    </span>
                    <span className="font-mono text-primary font-bold shrink-0">Q{index + 1}</span>
                    <CardTitle className="text-lg font-medium leading-snug"><LatexText text={q.text} /></CardTitle>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <Button variant="ghost" size="icon" onClick={() => moveQuestion(index, index - 1)} disabled={index === 0} aria-label={`Move question ${index + 1} up`}><ArrowUp className="w-4 h-4" /></Button>
                    <Button variant="ghost" size="icon" onClick={() => moveQuestion(index, index + 1)} disabled={index === questions.length - 1} aria-label={`Move question ${index + 1} down`}><ArrowDown className="w-4 h-4" /></Button>
                    <Button variant="ghost" size="icon" onClick={() => startEditing(q)} aria-label={`Edit question ${index + 1}`}><Edit3 className="w-4 h-4" /></Button>
                    <Button variant="ghost" size="icon" onClick={() => handleShuffleOptions(q.id)} className="text-muted-foreground" title="Shuffle answer options" aria-label="Shuffle options"><RefreshCw className="w-4 h-4 rotate-90" /></Button>
                    {regeneratingIndex === index ? (
                      <Button variant="ghost" size="icon" disabled className="text-primary" aria-label="Regenerating"><Loader2 className="w-4 h-4 animate-spin" /></Button>
                    ) : onRegenerateQuestion && (
                      <Button variant="ghost" size="icon" onClick={() => handleRegenQuestion(index)} className="text-primary" aria-label={`Regenerate question ${index + 1}`}><RefreshCw className="w-4 h-4" /></Button>
                    )}
                    <Button variant="ghost" size="icon" onClick={() => handleDelete(q.id)} className="text-destructive" aria-label={`Delete question ${index + 1}`}><Trash2 className="w-4 h-4" /></Button>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {q.options.map((opt, i) => (
                      <div key={i} className={cn(
                        "p-3 rounded-lg border text-sm flex items-center gap-3",
                        q.correctAnswerIndex === i ? "bg-primary/5 border-primary/20 text-primary font-semibold" : "bg-secondary/20 border-border/30"
                      )}>
                        <span className="text-muted-foreground font-mono">{String.fromCharCode(65 + i)}</span>
                        <span className="flex-1"><LatexText text={opt} /></span>
                        {q.correctAnswerIndex === i && <CheckCircle2 className="ml-auto w-4 h-4 text-primary shrink-0" />}
                      </div>
                    ))}
                  </div>
                  {(() => {
                    const qIssues = validationIssues.filter(i => i.questionIndex === index);
                    if (!qIssues.length) return null;
                    return (
                      <div className="space-y-1">
                        {qIssues.map((issue, ii) => (
                          <div key={ii} className={cn(
                            "flex items-start gap-2 p-2 rounded text-xs",
                            issue.severity === 'error' ? "bg-destructive/5 text-destructive" : "bg-warning/5 text-warning"
                          )}>
                            <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                            <span>{issue.message}</span>
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                  <div className="flex flex-wrap items-center gap-4">
                    <button
                      type="button"
                      onClick={() => setExpandedId(expandedId === q.id ? null : q.id)}
                      className="flex items-center gap-2 text-xs text-muted-foreground hover:text-primary transition-colors rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {expandedId === q.id ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                      {expandedId === q.id ? "Hide notes" : "Show notes"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setTranslatingIds(prev => ({ ...prev, [q.id]: !prev[q.id] }))}
                      aria-expanded={!!translatingIds[q.id]}
                      className={cn(
                        "flex items-center gap-1.5 text-xs transition-colors rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        translatingIds[q.id] ? "text-primary font-medium" : "text-muted-foreground hover:text-primary"
                      )}
                    >
                      <Languages className="w-3.5 h-3.5" />
                      {translatingIds[q.id] ? "Hide translation" : "Translate"}
                    </button>
                  </div>
                  {expandedId === q.id && (
                    <div className="p-3 bg-primary/5 rounded-lg border border-primary/10 text-xs text-muted-foreground italic leading-relaxed">
                      <LatexText text={q.explanation} />
                    </div>
                  )}
                  {translatingIds[q.id] && (
                    <QuestionTranslator
                      questionId={q.id}
                      text={q.text}
                      options={q.options}
                      compact
                      onClose={() => setTranslatingIds(prev => ({ ...prev, [q.id]: false }))}
                    />
                  )}
                </CardContent>
              </>
            )}
          </Card>
        ))}
      </div>

      <AdvancedScoringSection value={scoring} onChange={setScoring} />
      <AdvancedGovernanceSection value={governance} onChange={setGovernance} />

      <div className="fixed bottom-0 left-0 right-0 p-4 md:p-6 bg-background border-t border-border/20 z-50 flex flex-col md:flex-row items-center justify-center gap-4 md:gap-6 shadow-elevation-medium">
        <div className="flex items-center gap-3 text-sm">
           <div className={cn(
               "w-3 h-3 rounded-full",
               questions.length < 3 ? "bg-destructive" : "bg-primary"
           )} />
           <span className="font-bold">{questions.length} Questions Ready</span>
           {questions.length < 3 && (
<div className="flex items-center gap-2 text-destructive font-bold text-xs">
                    <AlertTriangle className="w-4 h-4" /> Minimum 3 questions required.
                </div>
           )}
        </div>
        <Button 
            disabled={questions.length < 3} 
            size="lg" 
            onClick={() => setIsModalOpen(true)}
            className="h-14 px-12 text-xl font-headline"
        >
          CREATE ARENA <ChevronUp className="ml-2" />
        </Button>
      </div>

      <AlertDialog open={deleteConfirmId !== null} onOpenChange={() => setDeleteConfirmId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Question?</AlertDialogTitle>
            <AlertDialogDescription>
              This cannot be undone. The question will be permanently removed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setDeleteConfirmId(null)}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={isModalOpen} onOpenChange={setIsModalOpen}>
        <DialogContent className="sm:max-w-md">
            <DialogHeader>
                <DialogTitle className="text-2xl font-headline text-primary uppercase">Create Arena</DialogTitle>
                <DialogDescription>Finalize the parameters for this arena.</DialogDescription>
            </DialogHeader>
            <div className="space-y-6 py-4">
                <div className="space-y-2">
                    <Label htmlFor="quiz-title">Arena Designation (Title)</Label>
                    <Input 
                        id="quiz-title" 
                        placeholder="Arena Operations" 
                        maxLength={60}
                        value={quizTitle}
                        onChange={e => setQuizTitle(e.target.value)}
                    />
                </div>
                <div className="space-y-2">
                    <Label htmlFor="global-timer">Timer (Seconds)</Label>
                    <Input 
                        id="global-timer" 
                        type="number" 
                        min={10} 
                        max={120} 
                        value={globalTimer}
                        onChange={e => setGlobalTimer(parseInt(e.target.value))}
                    />
                    <p className="text-xs text-muted-foreground">Default: 30s</p>
                </div>

            </div>
            <DialogFooter className="sm:justify-start">
                <Button 
                    className="w-full h-12 text-lg font-headline" 
                    disabled={!quizTitle || isSubmitting}
                    onClick={handleCreateRoom}
                >
                    {isSubmitting ? <Loader2 className="animate-spin" /> : <Sparkles className="mr-2" />}
                    CREATE ARENA
                </Button>
            </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
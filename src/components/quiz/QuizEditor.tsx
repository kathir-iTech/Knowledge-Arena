'use client';

import React, { useState, useRef, useEffect, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useForm, useFieldArray } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { useAuth } from '@/hooks/useAuth';
import { quizService } from '@/services/quiz.service';
import { questionService } from '@/services/game.service';
import { presenceService, type PresenceMap } from '@/services/presence.service';
import { coEditorsOnQuestion, isNewerWrite, type CoEditorPresence } from '@/lib/co-edit';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage, FormDescription } from '@/components/ui/form';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogAction, AlertDialogCancel } from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Trash2, PlusCircle, Loader2, PencilRuler, ArrowLeft, Download, Users, AlertTriangle, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { AICopilot } from '@/components/quiz/AICopilot';
import { QuestionBankImportModal, type BankQuestion } from '@/components/quiz/QuestionBankImportModal';

export interface ExistingQuestion {
  id: string;
  text: string;
  options: string[];
  timer: number;
  sort_index: number;
}

export interface ExistingAnswerKey {
  questionId: string;
  correct_option_index: number;
}

interface QuizEditorProps {
  quizId: string;
  initialTitle: string;
  initialQuestions: ExistingQuestion[];
  initialAnswerKeys: ExistingAnswerKey[];
  initialUpdatedAt?: number | null;
}

const questionSchema = z.object({
  id: z.string(),
  text: z.string().min(5, 'Question text must be at least 5 characters long.'),
  options: z.array(z.string().min(1, 'Option text cannot be empty.')).min(2, 'Must have at least 2 options.').max(4, 'You can have at most 4 options.'),
  correctAnswerIndex: z.coerce.number().min(0, 'You must select a correct answer.'),
  timer: z.coerce.number().min(5, 'Timer must be at least 5 seconds.').max(120, 'Timer cannot exceed 120 seconds.'),
});

const editSchema = z.object({
  title: z.string().min(3, 'Quiz title must be at least 3 characters long.'),
  questions: z.array(questionSchema).min(1, 'A quiz must have at least one question.'),
});

type EditFormData = z.infer<typeof editSchema>;

function buildDefaultQuestions(initialQuestions: ExistingQuestion[], initialAnswerKeys: ExistingAnswerKey[]) {
  const akMap = new Map(initialAnswerKeys.map(ak => [ak.questionId, ak.correct_option_index]));
  return initialQuestions.map(q => ({
    id: q.id,
    text: q.text,
    options: q.options,
    correctAnswerIndex: akMap.has(q.id) ? akMap.get(q.id)! : 0,
    timer: q.timer,
  }));
}

export function QuizEditor({ quizId, initialTitle, initialQuestions, initialAnswerKeys, initialUpdatedAt }: QuizEditorProps) {
  const router = useRouter();
  const { user } = useAuth();
  const { toast } = useToast();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittedRef = useRef(false);
  const [deleteConfirm, setDeleteConfirm] = useState<number | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importedIds, setImportedIds] = useState<Set<string>>(new Set());
  const [coPresence, setCoPresence] = useState<PresenceMap>({});
  const [activeQuestionId, setActiveQuestionId] = useState<string | null>(initialQuestions[0]?.id ?? null);
  const [remoteConflict, setRemoteConflict] = useState<{ updatedAt: number; updatedBy: string | null } | null>(null);
  const [isReloadingLatest, setIsReloadingLatest] = useState(false);
  const loadedAtRef = useRef<number>(typeof initialUpdatedAt === 'number' ? initialUpdatedAt : Date.now());
  const selfSavingRef = useRef(false);

  const form = useForm<EditFormData>({
    resolver: zodResolver(editSchema),
    defaultValues: {
      title: initialTitle,
      questions: buildDefaultQuestions(initialQuestions, initialAnswerKeys),
    },
  });

  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: 'questions',
  });

  // Subscribe to co-commander authoring presence and broadcast which question we are editing.
  useEffect(() => {
    const unsub = presenceService.subscribeToPresence(quizId, setCoPresence);
    return () => unsub();
  }, [quizId]);

  useEffect(() => {
    if (!user?.id) return;
    return presenceService.setCoEditPresence(quizId, user.id, user.name, activeQuestionId);
  }, [quizId, user?.id, user?.name, activeQuestionId]);

  // LWW conflict guard: detect newer saves on the arena while keeping config/settings locked.
  useEffect(() => {
    const unsub = quizService.subscribeToQuiz(quizId, (remote) => {
      if (!remote || selfSavingRef.current) return;
      if (isNewerWrite(remote.questions_updated_at, loadedAtRef.current)) {
        setRemoteConflict({
          updatedAt: remote.questions_updated_at as number,
          updatedBy: remote.questions_updated_by ?? null,
        });
      }
    });
    return () => unsub();
  }, [quizId]);

  const coEditorPresences = useMemo<CoEditorPresence[]>(() => {
    return Object.entries(coPresence)
      .filter(([, entry]) => entry && entry.role === 'commander' && entry.online !== false)
      .map(([uid, entry]) => ({
        uid,
        name: entry.name ?? null,
        questionId: entry.questionId ?? null,
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
      }));
  }, [coPresence]);

  const otherEditorsCount = useMemo(
    () => coEditorPresences.filter(p => p.uid !== (user?.id ?? '')).length,
    [coEditorPresences, user?.id]
  );

  const handleReloadLatest = async () => {
    setIsReloadingLatest(true);
    try {
      const [latestQuiz, latestQs, latestAks] = await Promise.all([
        quizService.getQuizById(quizId),
        questionService.getQuestionsByQuizId(quizId),
        questionService.getAnswerKeys(quizId),
      ]);
      form.reset({
        title: latestQuiz.title,
        questions: buildDefaultQuestions(latestQs, latestAks),
      });
      loadedAtRef.current = latestQuiz.questions_updated_at ?? Date.now();
      setRemoteConflict(null);
      toast({ title: 'Reloaded Latest Questions', description: 'Synced with the newest saved arena revision.' });
    } catch {
      toast({ variant: 'destructive', title: 'Reload Failed', description: 'Could not reload the latest revision.' });
    } finally {
      setIsReloadingLatest(false);
    }
  };

  const handleKeepMyEdits = () => {
    if (remoteConflict) {
      loadedAtRef.current = remoteConflict.updatedAt;
      setRemoteConflict(null);
    }
  };

  const onSubmit = async (data: EditFormData) => {
    if (!user || user.role !== 'commander') {
      toast({ variant: 'destructive', title: 'Error', description: 'Unauthorized.' });
      return;
    }
    if (remoteConflict) {
      toast({
        variant: 'destructive',
        title: 'Resolve Revision Conflict First',
        description: 'Another revision was saved concurrently. Reload latest or keep your edits above before saving.',
      });
      return;
    }
    if (submittedRef.current) return;
    submittedRef.current = true;
    selfSavingRef.current = true;
    setIsSubmitting(true);

    try {
      await quizService.updateQuiz(quizId, { title: data.title });

      const questionPayload = data.questions.map((q, idx) => ({
        text: q.text,
        options: q.options,
        timer: q.timer,
        sort_index: idx,
      }));

      const answerKeyPayload = data.questions.map((q) => ({
        questionId: q.id,
        correct_option_index: q.correctAnswerIndex,
      }));

      await questionService.replaceQuizContent(quizId, questionPayload, answerKeyPayload, user.id);
      loadedAtRef.current = Date.now();

      toast({ title: 'Arena Updated', description: 'Quiz changes have been saved.' });
      router.push('/commander/dashboard');
    } catch (error: unknown) {
      toast({ variant: 'destructive', title: 'Update Failed', description: error instanceof Error ? error.message : 'Unknown error' });
    } finally {
      setIsSubmitting(false);
      submittedRef.current = false;
      selfSavingRef.current = false;
    }
  };

  const addOption = (qIdx: number) => {
    const opts = form.getValues(`questions.${qIdx}.options`);
    if (opts.length < 4) form.setValue(`questions.${qIdx}.options`, [...opts, '']);
  };

  const handleBankImport = (bankQuestions: BankQuestion[]) => {
    const newImported = new Set(importedIds);
    for (const bq of bankQuestions) {
      const newId = uuidv4();
      append({
        id: newId,
        text: bq.text,
        options: bq.options,
        correctAnswerIndex: bq.correct_option_index,
        timer: 30,
      });
      newImported.add(newId);
    }
    setImportedIds(newImported);
    toast({
      title: 'Questions Imported',
      description: `${bankQuestions.length} question${bankQuestions.length !== 1 ? 's' : ''} added from the question bank.`,
    });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <Button variant="ghost" size="icon" onClick={() => router.push('/commander/dashboard')} aria-label="Back to dashboard">
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <h1 className="text-page-title font-headline tracking-tight">Edit Arena</h1>
            <p className="text-sm text-muted-foreground">Room Code: <code className="font-mono bg-muted px-2 py-0.5 rounded">{quizId}</code> · Scoring/governance stays locked in <code className="font-mono text-xs">config/settings</code></p>
          </div>
        </div>
        {otherEditorsCount > 0 && (
          <Badge variant="outline" className="gap-1.5 border-primary/30 text-primary">
            <Users className="w-3.5 h-3.5" aria-hidden="true" />
            {otherEditorsCount} co-editor{otherEditorsCount !== 1 ? 's' : ''} active
          </Badge>
        )}
      </div>

      {remoteConflict && (
        <div
          role="alert"
          aria-live="assertive"
          className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 rounded-[14px] border border-warning/40 bg-warning/10 p-4"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" aria-hidden="true" />
            <div className="text-xs space-y-0.5">
              <p className="font-semibold text-foreground">Concurrent Revision Conflict Detected</p>
              <p className="text-muted-foreground">
                Newer question edits were saved at {new Date(remoteConflict.updatedAt).toLocaleTimeString()}. Reload latest to avoid overwriting, or keep your draft explicitly.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button type="button" size="sm" variant="outline" onClick={handleReloadLatest} disabled={isReloadingLatest}>
              {isReloadingLatest ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" /> : <RefreshCw className="w-3.5 h-3.5 mr-1" />}
              Reload Latest
            </Button>
            <Button type="button" size="sm" variant="default" onClick={handleKeepMyEdits}>
              Keep My Edits
            </Button>
          </div>
        </div>
      )}

      <Form {...form}>
        <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-8 pb-40">
          <Card>
            <CardHeader>
              <CardTitle className="text-xl font-headline text-primary flex items-center gap-2">
                <PencilRuler className="w-5 h-5" />
                Arena Details
              </CardTitle>
            </CardHeader>
            <CardContent>
              <FormField control={form.control} name="title" render={({ field }) => (
                <FormItem>
                  <FormLabel>Arena Designation</FormLabel>
                  <FormControl><Input placeholder="e.g., Quantum Mechanics Masterclass" className="h-12 text-lg" {...field} /></FormControl>
                  <FormDescription>Update the name displayed to all gladiators.</FormDescription>
                  <FormMessage />
                </FormItem>
              )} />
            </CardContent>
          </Card>

          {/* AI Copilot — sidebar assistant */}
          <AICopilot
            titleContext={form.watch('title') || initialTitle}
            questionContext={fields.length > 0 ? form.watch(`questions.0.text`) || undefined : undefined}
            onApplyQuestion={(q) => {
              append({ id: uuidv4(), text: q.text, options: q.options, correctAnswerIndex: q.correctAnswerIndex, timer: 30 });
              toast({ title: 'Question added from Copilot', description: q.text.slice(0, 60) });
            }}
          />

          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <h3 className="text-2xl font-headline uppercase tracking-tight text-primary/80">Questions</h3>
              <span className="text-xs font-mono bg-primary/10 text-primary px-3 py-1 rounded-full">{fields.length} TOTAL</span>
            </div>

            {fields.map((field, index) => {
              const cardCoEditors = coEditorsOnQuestion(coEditorPresences, user?.id ?? '', field.id);
              return (
              <Card
                key={field.id}
                onFocusCapture={() => setActiveQuestionId(field.id)}
                className="group relative pt-12 overflow-hidden"
              >
                <div className="absolute top-0 left-0 w-1 h-full bg-primary/15 group-hover:bg-primary/30 transition-colors duration-300 ease-out" />
                <div className="absolute top-3 left-4 flex flex-wrap items-center gap-2 pr-12">
                  <span className="text-[10px] font-black uppercase tracking-widest bg-primary/10 text-primary px-3 py-1 rounded-full">QUESTION {index + 1}</span>
                  {importedIds.has(field.id) && (
                    <span className="text-[9px] font-semibold uppercase tracking-wider bg-accent/15 text-accent px-2 py-0.5 rounded-full border border-accent/20">from bank</span>
                  )}
                  {cardCoEditors.length > 0 && (
                    <Badge variant="outline" className="text-[10px] border-warning/40 text-warning bg-warning/5 gap-1">
                      <Users className="w-3 h-3" aria-hidden="true" />
                      {cardCoEditors.map(e => e.name || e.uid.slice(0, 6)).join(', ')} editing
                    </Badge>
                  )}
                </div>

                <Button type="button" variant="ghost" size="icon" onClick={() => fields.length > 1 && setDeleteConfirm(index)} className="absolute top-3 right-3 text-muted-foreground hover:text-destructive hover:bg-destructive/5" disabled={fields.length <= 1} aria-label="Delete question"><Trash2 className="h-4 w-4" /></Button>

                <CardContent className="space-y-6">
                  <FormField control={form.control} name={`questions.${index}.text`} render={({ field }) => (
                    <FormItem>
                      <FormLabel>Question Text</FormLabel>
                      <FormControl><Textarea placeholder="Formulate the challenge..." className="min-h-[100px] text-lg leading-relaxed" {...field} /></FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />

                  <div className="space-y-3">
                    <FormLabel>Multiple Choice Options</FormLabel>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {form.watch(`questions.${index}.options`).map((_, optIdx) => (
                        <FormField key={`${field.id}-opt-${optIdx}`} control={form.control} name={`questions.${index}.options.${optIdx}`} render={({ field }) => (
                          <FormItem className="relative">
                            <div className="flex items-center gap-2">
                              <span className={cn(
                                "flex items-center justify-center w-8 h-8 rounded-lg font-mono text-sm border",
                                form.watch(`questions.${index}.correctAnswerIndex`) === optIdx
                                  ? "bg-primary text-primary-foreground border-primary"
                                  : "bg-secondary border-border"
                              )}>
                                {String.fromCharCode(65 + optIdx)}
                              </span>
                              <FormControl><Input placeholder={`Option ${String.fromCharCode(65 + optIdx)}`} className="h-10" {...field} /></FormControl>
                            </div>
                            {form.getValues(`questions.${index}.options`).length > 2 && (
                              <button type="button" onClick={() => {
                                const current = form.getValues(`questions.${index}.options`);
                                if (current.length > 2) {
                                  form.setValue(`questions.${index}.options`, current.filter((_, i) => i !== optIdx));
                                  const currentCorrect = form.getValues(`questions.${index}.correctAnswerIndex`);
                                  if (currentCorrect === optIdx) form.setValue(`questions.${index}.correctAnswerIndex`, -1);
                                  else if (currentCorrect > optIdx) form.setValue(`questions.${index}.correctAnswerIndex`, currentCorrect - 1);
                                }
                              }} aria-label={`Remove option ${String.fromCharCode(65 + optIdx)}`} className="absolute right-2 top-2 text-muted-foreground hover:text-destructive rounded-md p-0.5 transition-colors duration-300 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"><Trash2 className="h-3 w-3" /></button>
                            )}
                            <FormMessage />
                          </FormItem>
                        )} />
                      ))}
                    </div>
                    <Button type="button" variant="outline" size="sm" onClick={() => addOption(index)} disabled={form.watch(`questions.${index}.options`).length >= 4} className="mt-2"><PlusCircle className="mr-2 h-4 w-4" /> Add Option</Button>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6 p-4 bg-secondary/20 rounded-lg border border-border/20">
                    <FormField control={form.control} name={`questions.${index}.correctAnswerIndex`} render={({ field }) => (
                      <FormItem>
                        <FormLabel>Correct Answer</FormLabel>
                        <Select onValueChange={field.onChange} value={field.value > -1 ? String(field.value) : undefined}>
                          <FormControl><SelectTrigger><SelectValue placeholder="Identify the solution" /></SelectTrigger></FormControl>
                          <SelectContent>
                            {form.watch(`questions.${index}.options`).map((opt, oI) => (
                              <SelectItem key={oI} value={String(oI)} disabled={!opt}>
                                {`Option ${String.fromCharCode(65 + oI)}: ${opt.substring(0, 40)}${opt.length > 40 ? '...' : ''}`}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )} />
                    <FormField control={form.control} name={`questions.${index}.timer`} render={({ field }) => (
                      <FormItem>
                        <FormLabel>Timer (Seconds)</FormLabel>
                        <FormControl><Input type="number" {...field} /></FormControl>
                        <FormMessage />
                      </FormItem>
                    )} />
                  </div>
                </CardContent>
              </Card>
              );
            })}
          </div>

          <div className="fixed bottom-0 left-0 right-0 p-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] w-full max-w-4xl mx-auto flex flex-col md:flex-row gap-4 z-50 bg-background/80 backdrop-blur-xl border-t border-border/20 md:bg-transparent md:backdrop-blur-none md:border-t-0 md:bottom-6 md:left-1/2 md:-translate-x-1/2 md:p-0 md:pb-0">
            <Button
              type="button"
              variant="secondary"
              onClick={() => append({ id: uuidv4(), text: '', options: ['', ''], correctAnswerIndex: -1, timer: 30 })}
              className="w-full md:w-auto h-14 px-8"
            >
              <PlusCircle className="mr-2 h-4 w-4" />
              Add Question
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setImportModalOpen(true)}
              className="w-full md:w-auto h-14 px-8"
            >
              <Download className="mr-2 h-4 w-4" />
              Import from Bank
            </Button>
            <Button
              type="submit"
              className="w-full md:flex-1 h-14 text-xl font-headline"
              disabled={isSubmitting || remoteConflict !== null}
            >
              {isSubmitting ? <Loader2 className="animate-spin mr-2 h-4 w-4" /> : 'SAVE CHANGES'}
            </Button>
          </div>
        </form>
      </Form>

      <AlertDialog open={deleteConfirm !== null} onOpenChange={() => setDeleteConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Question?</AlertDialogTitle>
            <AlertDialogDescription>
              This question will be permanently removed from the arena. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setDeleteConfirm(null)}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (deleteConfirm !== null) remove(deleteConfirm); setDeleteConfirm(null); }} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <QuestionBankImportModal
        open={importModalOpen}
        onOpenChange={setImportModalOpen}
        onImport={handleBankImport}
      />
    </div>
  );
}

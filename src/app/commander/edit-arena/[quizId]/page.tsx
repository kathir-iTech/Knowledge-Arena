'use client';

import React, { useState, useEffect } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { quizService } from '@/services/quiz.service';
import { questionService } from '@/services/game.service';
import { useAuth } from '@/hooks/useAuth';
import { QuizEditor } from '@/components/quiz/QuizEditor';
import { ShieldX } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import type { ValidatedQuiz } from '@/lib/schemas';
import type { ExistingQuestion, ExistingAnswerKey } from '@/components/quiz/QuizEditor';

export default function EditArenaPage() {
  const { quizId } = useParams<{ quizId: string }>();
  const router = useRouter();
  const { user, isLoading: isAuthLoading } = useAuth();
  const [quiz, setQuiz] = useState<ValidatedQuiz | null>(null);
  const [questions, setQuestions] = useState<ExistingQuestion[]>([]);
  const [answerKeys, setAnswerKeys] = useState<ExistingAnswerKey[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(false);
  const [errorMsg, setErrorMsg] = useState('This arena does not exist or you do not have permission to edit it.');

  useEffect(() => {
    if (!quizId || isAuthLoading) return;
    if (!user) { router.push('/'); return; }

    const load = async () => {
      try {
        const q = await quizService.getQuizById(quizId);
        if (q.created_by !== user.id) throw new Error('Not authorized');
        if (q.status !== 'waiting') throw new Error('Can only edit a waiting arena');
        setQuiz(q);

        const [qs, aks] = await Promise.all([
          questionService.getQuestionsByQuizId(quizId),
          questionService.getAnswerKeys(quizId),
        ]);
        setQuestions(qs);
        setAnswerKeys(aks);
      } catch (e) {
        if (e instanceof Error && e.message === 'Can only edit a waiting arena') {
          setErrorMsg('This arena is already live or finished and cannot be edited.');
        }
        setError(true);
      } finally {
        setIsLoading(false);
      }
    };
    load();
  }, [quizId, user, isAuthLoading, router]);

  if (isLoading || isAuthLoading) {
    return (
      <div className="page-container space-y-6 animate-in safe-top safe-bottom">
        <div className="flex items-center gap-4">
          <Skeleton className="h-9 w-9 rounded-[10px]" />
          <div className="space-y-2">
            <Skeleton className="h-8 w-40" />
            <Skeleton className="h-4 w-64" />
          </div>
        </div>
        <Skeleton className="h-44 w-full rounded-[16px]" />
        <Skeleton className="h-64 w-full rounded-[16px]" />
        <div className="flex flex-col md:flex-row gap-4">
          <Skeleton className="h-14 w-full md:w-52 rounded-[10px]" />
          <Skeleton className="h-14 w-full md:flex-1 rounded-[10px]" />
        </div>
      </div>
    );
  }

  if (error || !quiz) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen text-center gap-5 animate-in p-4 safe-top safe-bottom">
        <ShieldX className="w-14 h-14 text-destructive" />
        <h1 className="text-2xl font-headline text-destructive">Cannot Edit</h1>
        <p className="text-sm text-muted-foreground max-w-md">{errorMsg}</p>
        <Button size="lg" className="h-11" onClick={() => router.push('/commander/dashboard')}>Return to Dashboard</Button>
      </div>
    );
  }

  return (
    <div className="page-container safe-top safe-bottom animate-in">
      <QuizEditor
        quizId={quizId}
        initialTitle={quiz.title}
        initialQuestions={questions}
        initialAnswerKeys={answerKeys}
        initialUpdatedAt={quiz.questions_updated_at ?? quiz.created_at ?? null}
      />
    </div>
  );
}

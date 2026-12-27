'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { useAuth } from '@/hooks/useAuth';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { quizService } from '@/services/quiz.service';
import { participantService } from '@/services/participant.service';
import { Swords, Users, Calendar, ArrowLeft, Search, Download, Star, Trophy, AlertTriangle, RefreshCw, BarChart3 } from 'lucide-react';

import { useRouter } from 'next/navigation';
import { useToast } from '@/hooks/use-toast';
import type { ValidatedQuiz, ValidatedParticipant } from '@/lib/schemas';

export default function CommanderHistoryPage() {
  const { user } = useAuth();
  const router = useRouter();
  const [quizzes, setQuizzes] = useState<ValidatedQuiz[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const fetchQuizzes = useCallback(() => {
    if (!user) return;
    setLoading(true);
    setError(null);
    quizService.getQuizzesByCreator(user.id)
      .then(setQuizzes)
      .catch(() => { setError('Failed to load battle history. Please try again.'); setQuizzes([]); })
      .finally(() => setLoading(false));
  }, [user]);

  useEffect(() => { fetchQuizzes(); }, [fetchQuizzes]);

  const finishedQuizzes = useMemo(() => {
    let result = quizzes.filter(q => q.status === 'finished' && !q.archived);
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      result = result.filter(quiz => quiz.title.toLowerCase().includes(q) || quiz.id.toLowerCase().includes(q));
    }
    return result.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
  }, [quizzes, search]);

  if (loading) {
    return (
      <div className="page-container animate-in space-y-4 safe-bottom">
        <div className="flex items-center gap-3">
          <Skeleton className="h-9 w-9 rounded-[10px]" />
          <Skeleton className="h-8 w-56" />
        </div>
        <Skeleton className="h-10 w-full max-w-md" />
        <div className="space-y-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-24 w-full rounded-[16px]" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="page-container safe-bottom animate-in">
      <div className="flex items-center gap-3 mb-6">
        <Button variant="ghost" size="icon" onClick={() => router.push('/commander/dashboard')} aria-label="Back to dashboard">
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h1 className="text-page-title font-headline tracking-tight">Battle History</h1>
        <span className="text-sm text-muted-foreground ml-auto">{finishedQuizzes.length} battle{finishedQuizzes.length !== 1 ? 's' : ''}</span>
      </div>

      <div className="relative max-w-md mb-6">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
        <Input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search by name or room code..."
          className="pl-9"
        />
      </div>

      {error ? (
        <Card className="border-destructive/40">
          <CardContent className="py-14 text-center">
            <AlertTriangle className="w-10 h-10 text-destructive mx-auto mb-4" />
            <p className="text-base font-medium mb-1">Failed to load battle history</p>
            <p className="text-sm text-muted-foreground mb-4">{error}</p>
            <Button variant="outline" onClick={fetchQuizzes}>
              <RefreshCw className="w-4 h-4 mr-2" /> Retry
            </Button>
          </CardContent>
        </Card>
      ) : finishedQuizzes.length === 0 ? (
        <div className="py-16 text-center border-2 border-dashed border-border/50 rounded-[18px]">
          <Swords className="w-10 h-10 text-muted-foreground mx-auto mb-4" />
          <p className="text-base text-muted-foreground mb-4">
            {search ? 'No battles match your search.' : 'No completed battles yet.'}
          </p>
          {!search && <Button asChild><Link href="/commander/dashboard">Create an Arena</Link></Button>}
        </div>
      ) : (
        <div className="space-y-4">
          {finishedQuizzes.map(q => (
            <BattleHistoryCard key={q.id} quiz={q} />
          ))}
        </div>
      )}
    </div>
  );
}

function BattleHistoryCard({ quiz }: { quiz: ValidatedQuiz }) {
  const { toast } = useToast();
  const snapshot =
    quiz.leaderboard_snapshot &&
    Array.isArray(quiz.leaderboard_snapshot.entries) &&
    typeof quiz.leaderboard_snapshot.total === 'number'
      ? quiz.leaderboard_snapshot
      : null;
  const [participants, setParticipants] = useState<ValidatedParticipant[]>([]);

  useEffect(() => {
    if (snapshot) return;
    const sub = participantService.subscribeToParticipants(quiz.id, setParticipants);
    return () => sub();
  }, [quiz.id, snapshot]);

  const studentParticipants = snapshot
    ? snapshot.entries
    : participants.filter(p => p.user_id !== quiz.created_by);
  const participantCount = snapshot ? snapshot.total : studentParticipants.length;
  const sorted = snapshot
    ? snapshot.entries
    : [...studentParticipants].sort((a, b) => b.score - a.score);
  const winner = sorted[0];
  const avgScore = snapshot
    ? snapshot.avgScore
    : (sorted.length > 0 ? Math.round(sorted.reduce((s, p) => s + p.score, 0) / sorted.length) : 0);

  const exportCSV = async () => {
    let exportRows = sorted;
    if (snapshot && snapshot.entries.length < snapshot.total) {
      try {
        const all = await participantService.getAllParticipants(quiz.id);
        exportRows = all
          .filter(p => p.user_id !== quiz.created_by && p.status !== 'blocked')
          .sort((a, b) => b.score - a.score);
      } catch {
        // Fall back to snapshot entries if live fetch fails, and warn the Commander.
        toast({
          variant: 'destructive',
          title: 'Partial Export',
          description: `Could not load all ${snapshot.total} participants — exported top ${snapshot.entries.length} snapshot rows.`,
        });
      }
    }
    const rows = [['Rank', 'Name', 'Score', 'Status']];
    exportRows.forEach((p, i) => {
      rows.push([String(i + 1), p.name || p.user_id.slice(0, 8), String(p.score), p.status]);
    });
    const csv = rows.map(r => `"${r.map(c => c.replace(/"/g, '""')).join('","')}"`).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `arena-${quiz.id}-results.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Card>
      <CardContent className="p-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 sm:gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 mb-1">
              <span className="text-card-title font-headline tracking-tight break-words">{quiz.title}</span>
              <Badge variant="default" className="text-[10px] shrink-0">COMPLETED</Badge>
            </div>
            <div className="flex items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground mt-1.5 flex-wrap">
              <span className="font-mono text-[11px] bg-muted/50 px-2 py-0.5 rounded-[6px]">{quiz.id}</span>
              <span className="flex items-center gap-1">
                <Users className="w-3 h-3" />
                {participantCount} participant{participantCount !== 1 ? 's' : ''}
              </span>
              <span className="flex items-center gap-1">
                <Calendar className="w-3 h-3" />
                {new Date(quiz.created_at || 0).toLocaleDateString()}
              </span>
              <span className="flex items-center gap-1">
                <Star className="w-3 h-3" />
                Avg: {avgScore}
              </span>
              {winner && (
                <span className="flex items-center gap-1">
                  <Trophy className="w-3 h-3 text-warning" />
                  {winner.name || winner.user_id.slice(0, 8)} ({winner.score} pts)
                </span>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0 border-t border-border/30 pt-3 sm:border-t-0 sm:pt-0">
            <Button size="sm" variant="outline" onClick={exportCSV} className="flex-1 sm:flex-none">
              <Download className="w-3.5 h-3.5 mr-1" /> CSV
            </Button>
            <Button asChild size="sm" variant="default" className="flex-1 sm:flex-none">
              <Link href={`/commander/analysis/${quiz.id}`}><BarChart3 className="w-3.5 h-3.5 mr-1" /> Analysis</Link>
            </Button>
            <Button asChild size="sm" variant="outline" className="flex-1 sm:flex-none">
              <Link href={`/battle/${quiz.id}`}>View</Link>
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

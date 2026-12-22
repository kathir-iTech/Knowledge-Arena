'use client';

import React, { useEffect, useState } from 'react';
import { collection, onSnapshot, type DocumentData } from 'firebase/firestore';
import { Award, Crown, Flame, Swords, Target, Zap, Lock } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { useFirebase } from '@/firebase';
import { COLLECTIONS } from '@/lib/constants';
import { cn } from '@/lib/utils';

interface UnlockedAchievement {
  id: string;
  title?: string;
  description?: string;
  icon?: string;
  quizId?: string;
  unlockedAt?: number;
}

const BADGE_CATALOG = [
  {
    id: 'first_blood',
    title: 'Arena Contender',
    description: 'Complete a live Quorena battle.',
    icon: Swords,
  },
  {
    id: 'arena_champion',
    title: 'Arena Champion',
    description: 'Place #1 in an arena with 2+ gladiators.',
    icon: Crown,
  },
  {
    id: 'streak_master',
    title: 'Streak Master',
    description: 'Hit a 3+ correct answer streak in one battle.',
    icon: Flame,
  },
  {
    id: 'sharpshooter',
    title: 'Sharpshooter',
    description: 'Answer 100% of arena questions accurately.',
    icon: Target,
  },
  {
    id: 'speed_demon',
    title: 'Speed Demon',
    description: 'Achieve elite time-decay scoring velocity.',
    icon: Zap,
  },
] as const;

export function AchievementsShelf({
  userId,
  compact = false,
}: {
  userId?: string;
  compact?: boolean;
}) {
  const { firestore } = useFirebase();
  const [unlockedMap, setUnlockedMap] = useState<Map<string, UnlockedAchievement>>(new Map());
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!userId || !firestore) {
      setUnlockedMap(new Map());
      setLoading(false);
      return;
    }

    const colRef = collection(firestore, COLLECTIONS.USERS, userId, COLLECTIONS.ACHIEVEMENTS);
    const unsub = onSnapshot(
      colRef,
      (snap) => {
        const next = new Map<string, UnlockedAchievement>();
        for (const d of snap.docs) {
          const data = d.data() as DocumentData;
          next.set(d.id, {
            id: d.id,
            title: typeof data.title === 'string' ? data.title : undefined,
            description: typeof data.description === 'string' ? data.description : undefined,
            icon: typeof data.icon === 'string' ? data.icon : undefined,
            quizId: typeof data.quizId === 'string' ? data.quizId : undefined,
            unlockedAt: typeof data.unlockedAt === 'number' ? data.unlockedAt : undefined,
          });
        }
        setUnlockedMap(next);
        setLoading(false);
      },
      () => {
        setLoading(false);
      }
    );

    return () => unsub();
  }, [userId, firestore]);

  const unlockedCount = BADGE_CATALOG.filter((b) => unlockedMap.has(b.id)).length;

  return (
    <Card className={compact ? 'card-hover' : undefined}>
      <CardHeader className="pb-3 flex flex-row items-center justify-between">
        <CardTitle className="text-base flex items-center gap-2">
          <Award className="w-4 h-4 text-warning" aria-hidden="true" />
          Achievements
        </CardTitle>
        <Badge variant="outline" className="text-[11px] font-mono tabular-nums">
          {loading ? '—' : `${unlockedCount}/${BADGE_CATALOG.length}`} unlocked
        </Badge>
      </CardHeader>
      <CardContent>
        <div className={cn('grid gap-2.5', compact ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5' : 'grid-cols-1 sm:grid-cols-2')}>
          {BADGE_CATALOG.map((item) => {
            const record = unlockedMap.get(item.id);
            const isUnlocked = !!record;
            const Icon = item.icon;
            return (
              <div
                key={item.id}
                className={cn(
                  'rounded-[12px] border p-3 transition-colors',
                  isUnlocked
                    ? 'border-warning/30 bg-warning/5'
                    : 'border-border/40 bg-muted/20 opacity-65'
                )}
              >
                <div className="flex items-start gap-2.5">
                  <div
                    className={cn(
                      'w-8 h-8 rounded-[9px] flex items-center justify-center shrink-0',
                      isUnlocked ? 'bg-warning/15 text-warning' : 'bg-muted text-muted-foreground'
                    )}
                  >
                    {isUnlocked ? (
                      <Icon className="w-4 h-4" aria-hidden="true" />
                    ) : (
                      <Lock className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold leading-snug break-words">
                      {record?.title || item.title}
                    </p>
                    {!compact && (
                      <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
                        {record?.description || item.description}
                      </p>
                    )}
                    {record?.unlockedAt && (
                      <p className="text-[10px] text-warning font-mono mt-1">
                        Unlocked {new Date(record.unlockedAt).toLocaleDateString()}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}

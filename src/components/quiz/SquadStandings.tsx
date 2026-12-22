'use client';

import React, { useMemo } from 'react';
import type { ValidatedParticipant } from '@/lib/schemas';
import type { PresenceMap } from '@/services/presence.service';
import { computeSquadStandings, type SquadDefinition } from '@/lib/squads';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Shield, Users, Trophy } from 'lucide-react';
import { cn } from '@/lib/utils';

interface SquadStandingsProps {
  participants: ValidatedParticipant[];
  teacherId: string;
  currentUserId: string;
  squads?: SquadDefinition[];
  presence?: PresenceMap | null;
  title?: string;
  className?: string;
}

export function SquadStandings({
  participants,
  teacherId,
  currentUserId,
  squads = [],
  presence,
  title = 'Squad Standings',
  className,
}: SquadStandingsProps) {
  const standings = useMemo(() => {
    const students = participants.filter(p => p.user_id !== teacherId);
    const onlineUids =
      presence == null
        ? null
        : new Set(
            Object.entries(presence)
              .filter(([, v]) => v?.online !== false)
              .map(([uid]) => uid)
          );
    return computeSquadStandings(students, squads, onlineUids);
  }, [participants, teacherId, squads, presence]);

  const selfSquadId = useMemo(
    () => participants.find(p => p.user_id === currentUserId)?.squad_id ?? null,
    [participants, currentUserId]
  );

  if (standings.length === 0) return null;

  return (
    <Card className={cn('w-full shadow-elevation-small', className)}>
      <CardHeader className="py-3 md:py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-semibold text-muted-foreground flex items-center gap-2">
            <Shield className="w-4 h-4 text-primary" aria-hidden="true" />
            {title}
          </CardTitle>
          <span className="text-[11px] text-muted-foreground">
            Derived · +10% per active member
          </span>
        </div>
      </CardHeader>
      <CardContent className="p-3 md:p-4 space-y-2.5">
        {standings.map((sq, idx) => {
          const isMySquad = !!selfSquadId && sq.squadId === selfSquadId;
          const multiplierPct = Math.round((1 + 0.1 * sq.activeCount) * 100) / 100;
          return (
            <div
              key={sq.squadId}
              className={cn(
                'flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3 rounded-[12px] border transition-colors',
                isMySquad
                  ? 'bg-primary/5 border-primary/25'
                  : idx === 0
                  ? 'bg-warning/[0.04] border-warning/20'
                  : 'bg-card border-border/50'
              )}
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      'inline-flex items-center justify-center w-5 h-5 rounded-full text-[11px] font-bold font-mono',
                      idx === 0
                        ? 'bg-warning/15 text-warning'
                        : 'bg-muted text-muted-foreground'
                    )}
                  >
                    {idx === 0 ? <Trophy className="w-3 h-3" aria-hidden="true" /> : idx + 1}
                  </span>
                  <span className="text-sm font-semibold truncate">{sq.squadName}</span>
                  {isMySquad && (
                    <Badge variant="outline" className="text-[10px] border-primary/30 text-primary">
                      Your Squad
                    </Badge>
                  )}
                  <Badge variant="secondary" className="text-[10px] gap-1 tabular-nums">
                    <Users className="w-3 h-3" aria-hidden="true" />
                    {sq.activeCount}/{sq.memberCount} active · ×{multiplierPct}
                  </Badge>
                </div>
                {sq.members.length > 0 && (
                  <p className="text-[11px] text-muted-foreground truncate">
                    {sq.members
                      .slice(0, 5)
                      .map(m => `${m.user_id === currentUserId ? 'You' : m.name || m.user_id.slice(0, 6)} (${m.score})`)
                      .join(' · ')}
                    {sq.members.length > 5 ? ` +${sq.members.length - 5} more` : ''}
                  </p>
                )}
              </div>
              <div className="flex items-baseline justify-end sm:justify-start gap-1.5 shrink-0 border-t border-border/30 pt-2 sm:border-t-0 sm:pt-0 sm:text-right">
                <span className="font-mono text-base font-bold text-foreground tabular-nums">
                  {sq.derivedScore}
                </span>
                <span className="text-[11px] text-muted-foreground">pts</span>
                {sq.activeCount > 0 && sq.rawScoreSum !== sq.derivedScore && (
                  <span className="text-[10px] text-muted-foreground font-mono tabular-nums">
                    (base {sq.rawScoreSum})
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

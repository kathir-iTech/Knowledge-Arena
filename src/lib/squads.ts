/**
 * R2-40 / Feature 40: Squad scoring helpers — pure derived aggregation.
 *
 * Squad score is DERIVED (sum of member scores with activity bonus), never
 * dual-written, so solo + squad coexist in one engine:
 *   S_squad = Σ S(u) · (1 + 0.1 · ActiveSquadMembers)
 * No mid-battle reassignment (enforced in rules when squads ship).
 * Does NOT touch battle-server tx; aggregation happens post-commit.
 */

export interface SquadMemberScore {
  uid: string;
  score: number;
  active: boolean;
}

export function squadScore(members: readonly SquadMemberScore[]): number {
  let sum = 0;
  let active = 0;
  for (const m of members) {
    const s = typeof m.score === 'number' && Number.isFinite(m.score) ? m.score : 0;
    sum += s;
    if (m.active) active++;
  }
  return Math.round(sum * (1 + 0.1 * active));
}

export interface SquadDefinition {
  id: string;
  name: string;
}

export interface SquadStandingMember {
  user_id: string;
  name?: string;
  avatar?: string;
  score: number;
  active: boolean;
  status: string;
}

export interface SquadStanding {
  squadId: string;
  squadName: string;
  derivedScore: number;
  rawScoreSum: number;
  memberCount: number;
  activeCount: number;
  members: SquadStandingMember[];
}

export interface SquadParticipantLike {
  user_id: string;
  name?: string;
  avatar?: string;
  score: number;
  status: string;
  squad_id?: string | null;
  squad_name?: string | null;
}

/**
 * Post-commit derived aggregation over student participants + optional squad definitions.
 * Returns standings sorted descending by derived squad score. Empty if no participant has a squad_id
 * and no squads were pre-registered.
 */
export function computeSquadStandings(
  participants: readonly SquadParticipantLike[],
  squads: readonly SquadDefinition[] = [],
  onlineUids?: ReadonlySet<string> | null
): SquadStanding[] {
  const buckets = new Map<string, { name: string; members: SquadStandingMember[] }>();

  for (const s of squads) {
    const sid = s.id.trim();
    if (!sid) continue;
    buckets.set(sid, { name: s.name.trim() || sid, members: [] });
  }

  for (const p of participants) {
    if (p.status === 'blocked') continue;
    const sid = typeof p.squad_id === 'string' ? p.squad_id.trim() : '';
    if (!sid) continue;
    const existing = buckets.get(sid);
    const active = onlineUids ? onlineUids.has(p.user_id) : p.status !== 'blocked';
    const member: SquadStandingMember = {
      user_id: p.user_id,
      name: p.name,
      avatar: p.avatar,
      score: typeof p.score === 'number' && Number.isFinite(p.score) ? p.score : 0,
      active,
      status: p.status,
    };
    if (existing) {
      existing.members.push(member);
    } else {
      buckets.set(sid, {
        name: (typeof p.squad_name === 'string' && p.squad_name.trim()) || sid,
        members: [member],
      });
    }
  }

  const out: SquadStanding[] = [];
  for (const [squadId, bucket] of buckets) {
    const scoreInputs: SquadMemberScore[] = bucket.members.map(m => ({
      uid: m.user_id,
      score: m.score,
      active: m.active,
    }));
    const rawScoreSum = bucket.members.reduce((acc, m) => acc + m.score, 0);
    const activeCount = bucket.members.filter(m => m.active).length;
    out.push({
      squadId,
      squadName: bucket.name,
      derivedScore: squadScore(scoreInputs),
      rawScoreSum,
      memberCount: bucket.members.length,
      activeCount,
      members: [...bucket.members].sort((a, b) => b.score - a.score),
    });
  }

  return out.sort((a, b) => b.derivedScore - a.derivedScore || b.rawScoreSum - a.rawScoreSum);
}

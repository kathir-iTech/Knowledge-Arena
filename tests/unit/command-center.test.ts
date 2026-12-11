import test from 'node:test';
import assert from 'node:assert/strict';
import { getTimerInfo, rankParticipants, isOnline, type CommandBattle, type CommandParticipant } from '@/lib/command-center';

test('rankParticipants excludes blocked users and sorts descending by score', () => {
  const list: CommandParticipant[] = [
    { uid: 'u1', name: 'Alice', score: 400, status: 'playing', answeredIds: [], timedOutIds: [], skippedIds: [] },
    { uid: 'u2', name: 'Bob', score: 900, status: 'blocked', answeredIds: [], timedOutIds: [], skippedIds: [] },
    { uid: 'u3', name: 'Carol', score: 750, status: 'finished', answeredIds: [], timedOutIds: [], skippedIds: [] },
  ];
  const ranked = rankParticipants(list);
  assert.deepEqual(ranked.map((p) => p.uid), ['u3', 'u1']);
});

test('getTimerInfo reports paused, idle, and live countdown fractions accurately', () => {
  const now = 1_700_000_010_000;
  const liveBattle: CommandBattle = {
    id: 'ABC123',
    title: 'Physics',
    status: 'live',
    mode: 'synchronized',
    current: 0,
    questionCount: 1,
    questionStartAt: now - 10_000,
    participants: [],
    questions: [{ id: 'q1', index: 0, timer: 30 }],
  };
  const liveInfo = getTimerInfo(liveBattle, now);
  assert.equal(liveInfo.state, 'running');
  assert.equal(liveInfo.seconds, 20);
  assert.equal(liveInfo.total, 30);

  const pausedInfo = getTimerInfo({ ...liveBattle, status: 'paused' }, now);
  assert.equal(pausedInfo.state, 'paused');
  assert.equal(pausedInfo.label, 'Paused');
});

test('isOnline honors PRESENCE_WINDOW_MS boundary', () => {
  const now = 1_000_000;
  assert.equal(isOnline(now - 5_000, now), true);
  assert.equal(isOnline(now - 120_000, now), false);
  assert.equal(isOnline(null, now), false);
});

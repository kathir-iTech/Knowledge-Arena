import type { LeaderboardEntry, WorkerEnv } from './types';

export interface ArchiveFlushPayload {
  battleId: string;
  title: string;
  finishedAtMs: number;
  participantCount: number;
  leaderboard: LeaderboardEntry[];
  questionStats: Array<{
    questionId: string;
    submittedCount: number;
    correctCount: number;
  }>;
  integrityEventsCount: number;
}

export interface ArchiveFlushResult {
  flushed: boolean;
  skipped?: boolean;
  reason?: string;
  writesCount: number;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToPkcs8(pem: string): ArrayBuffer {
  const normalized = pem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function mintGoogleAccessToken(
  clientEmail: string,
  privateKeyPem: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const headerB64 = bytesToBase64Url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claimB64 = bytesToBase64Url(
    enc.encode(
      JSON.stringify({
        iss: clientEmail,
        scope: 'https://www.googleapis.com/auth/datastore',
        aud: 'https://oauth2.googleapis.com/token',
        iat: nowSec,
        exp: nowSec + 3600,
      }),
    ),
  );
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8(privateKeyPem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${headerB64}.${claimB64}`)),
  );
  const assertion = `${headerB64}.${claimB64}.${bytesToBase64Url(sig)}`;

  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!res.ok) {
    throw new Error(`OAuth token exchange failed: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error('OAuth response missing access_token');
  }
  return data.access_token;
}

/**
 * Builds a compact single-batch Firestore REST `:commit` body (<= 3 writes total)
 * regardless of participant count (50, 300, or 5,000 students).
 */
export function buildFirestoreArchiveWrites(
  projectId: string,
  payload: ArchiveFlushPayload,
): Array<Record<string, unknown>> {
  const docRoot = `projects/${projectId}/databases/(default)/documents`;
  const summaryName = `${docRoot}/quizzes/${payload.battleId}/realtime_archive/summary`;
  const quizName = `${docRoot}/quizzes/${payload.battleId}`;

  return [
    {
      update: {
        name: summaryName,
        fields: {
          battleId: { stringValue: payload.battleId },
          title: { stringValue: payload.title },
          finishedAtMs: { integerValue: String(Math.floor(payload.finishedAtMs)) },
          participantCount: { integerValue: String(Math.floor(payload.participantCount)) },
          integrityEventsCount: { integerValue: String(Math.floor(payload.integrityEventsCount)) },
          leaderboardJson: { stringValue: JSON.stringify(payload.leaderboard) },
          questionStatsJson: { stringValue: JSON.stringify(payload.questionStats) },
        },
      },
    },
    {
      update: {
        name: quizName,
        fields: {
          status: { stringValue: 'finished' },
          participantCount: { integerValue: String(Math.floor(payload.participantCount)) },
          finished_at_ms: { integerValue: String(Math.floor(payload.finishedAtMs)) },
          realtime_archived: { booleanValue: true },
        },
      },
      updateMask: {
        fieldPaths: ['status', 'participantCount', 'finished_at_ms', 'realtime_archived'],
      },
    },
  ];
}

export async function flushBattleArchiveToFirestore(
  env: Pick<WorkerEnv, 'FIREBASE_PROJECT_ID' | 'FIREBASE_CLIENT_EMAIL' | 'FIREBASE_PRIVATE_KEY'>,
  payload: ArchiveFlushPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<ArchiveFlushResult> {
  const projectId = env.FIREBASE_PROJECT_ID?.trim() ?? '';
  const clientEmail = env.FIREBASE_CLIENT_EMAIL?.trim() ?? '';
  const privateKey = env.FIREBASE_PRIVATE_KEY?.trim() ?? '';
  if (!projectId || !clientEmail || !privateKey) {
    return { flushed: false, skipped: true, reason: 'missing_credentials', writesCount: 0 };
  }

  const accessToken = await mintGoogleAccessToken(
    clientEmail,
    privateKey,
    fetchImpl,
  );
  const writes = buildFirestoreArchiveWrites(projectId, payload);
  const commitUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:commit`;
  const res = await fetchImpl(commitUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ writes }),
  });
  if (!res.ok) {
    throw new Error(`Firestore commit failed: HTTP ${res.status}`);
  }
  return { flushed: true, writesCount: writes.length };
}

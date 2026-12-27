import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS } from '@/lib/constants';
import { auditService } from '@/services/audit.service';
import { getRecommendedModel, resolveModel } from '@/config/gemini-models';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { clearAiPlatformConfigCache } from '@/ai/runtime';
import { isSafeImageDataUri } from '@/ai/json-repair';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

const SETTINGS_DOC_ID = 'global';

const defaultSettings = {
  institutionName: '',
  institutionLogo: '',
  theme: 'system',
  workspaceName: 'Quorena',
  auth: {
    allowCommanderSelfRegistration: false,
    allowGladiatorRegistration: false,
  },
  battle: {
    questionTimerDefault: 30,
    maxQuestions: 50,
    defaultDifficulty: 'medium',
    autoEndBattle: false,
  },
  ai: {
    enabled: true,
    defaultModel: getRecommendedModel().id,
    maxPdfSize: 10,
    spacedRepetitionEnabled: true,
  },
  messaging: {
    enableAnnouncements: true,
    enableChat: true,
  },
  exportPreferences: {
    includeStudentNames: true,
    includeScores: true,
    includeTimestamps: true,
  },
};

function isSafeLogoUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (trimmed.toLowerCase().startsWith('data:')) {
    return isSafeImageDataUri(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

const PlatformSettingsPatchSchema = z.object({
  institutionName: z.string().max(160).optional(),
  institutionLogo: z.string().max(2048).refine(isSafeLogoUrl, 'Invalid institution logo URL').optional(),
  theme: z.enum(['system', 'light', 'dark']).optional(),
  workspaceName: z.string().min(1).max(80).optional(),
  auth: z.object({
    allowCommanderSelfRegistration: z.boolean().optional(),
    allowGladiatorRegistration: z.boolean().optional(),
  }).optional(),
  battle: z.object({
    questionTimerDefault: z.number().int().min(5).max(300).optional(),
    maxQuestions: z.number().int().min(1).max(200).optional(),
    defaultDifficulty: z.enum(['easy', 'medium', 'moderate', 'hard']).optional(),
    autoEndBattle: z.boolean().optional(),
  }).optional(),
  ai: z.object({
    enabled: z.boolean().optional(),
    defaultModel: z.string().min(1).max(120).optional(),
    maxPdfSize: z.number().int().min(1).max(50).optional(),
    spacedRepetitionEnabled: z.boolean().optional(),
  }).optional(),
  messaging: z.object({
    enableAnnouncements: z.boolean().optional(),
    enableChat: z.boolean().optional(),
  }).optional(),
  exportPreferences: z.object({
    includeStudentNames: z.boolean().optional(),
    includeScores: z.boolean().optional(),
    includeTimestamps: z.boolean().optional(),
  }).optional(),
}).strict();

export async function GET(req: NextRequest) {
  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rl = await enforceRateLimit(`settings:read:${auth.uid}`, Limits.READ_PER_USER);
    if (rl) return rl;

    const docRef = getAdminDb().collection(COLLECTIONS.PLATFORM_SETTINGS).doc(SETTINGS_DOC_ID);
    const docSnap = await docRef.get();

    if (!docSnap.exists) {
      return NextResponse.json({ settings: defaultSettings });
    }

    const data = docSnap.data()!;
    const resolvedSpacedRepetition =
      typeof data.ai?.spacedRepetitionEnabled === 'boolean'
        ? data.ai.spacedRepetitionEnabled
        : typeof data.spacedRepetitionEnabled === 'boolean'
          ? data.spacedRepetitionEnabled
          : defaultSettings.ai.spacedRepetitionEnabled;
    const merged = {
      ...defaultSettings,
      ...data,
      auth: { ...defaultSettings.auth, ...(data.auth || {}) },
      battle: { ...defaultSettings.battle, ...(data.battle || {}) },
      ai: {
        ...defaultSettings.ai,
        ...(data.ai || {}),
        defaultModel: resolveModel(data.ai?.defaultModel),
        spacedRepetitionEnabled: resolvedSpacedRepetition,
      },
      messaging: { ...defaultSettings.messaging, ...(data.messaging || {}) },
      exportPreferences: { ...defaultSettings.exportPreferences, ...(data.exportPreferences || {}) },
    };

    return NextResponse.json(
      { settings: merged },
      { headers: { 'Cache-Control': 'private, max-age=10, stale-while-revalidate=60' } }
    );
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Settings GET] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rateLimitResponse = await enforceRateLimit(
      `write:${auth.uid}`,
      Limits.WRITE_PER_USER,
      { actor: auth.uid, actorRole: 'executive', target: 'settings' }
    );
    if (rateLimitResponse) return rateLimitResponse;

    const body = await req.json().catch(() => null);
    if (!body?.settings || typeof body.settings !== 'object') {
      return NextResponse.json({ error: 'settings are required' }, { status: 400 });
    }

    const parsed = PlatformSettingsPatchSchema.safeParse(body.settings);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid settings payload' },
        { status: 400 }
      );
    }

    const sanitized = parsed.data;
    if (sanitized.ai?.defaultModel) {
      sanitized.ai.defaultModel = resolveModel(sanitized.ai.defaultModel);
    }

    const writePayload: Record<string, unknown> = { ...sanitized };
    if (typeof sanitized.ai?.spacedRepetitionEnabled === 'boolean') {
      writePayload.spacedRepetitionEnabled = sanitized.ai.spacedRepetitionEnabled;
    }

    await getAdminDb()
      .collection(COLLECTIONS.PLATFORM_SETTINGS)
      .doc(SETTINGS_DOC_ID)
      .set(writePayload, { merge: true });

    clearAiPlatformConfigCache();

    await auditService.record({
      timestamp: Date.now(),
      actor: auth.uid,
      actorRole: 'executive',
      action: 'settings_changed',
      target: 'global',
      metadata: { updatedKeys: Object.keys(sanitized) },
    });

    return NextResponse.json({ success: true, settings: sanitized });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Settings PUT] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  return PUT(req);
}

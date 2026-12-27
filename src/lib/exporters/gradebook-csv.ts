import type { ExportQuestion, ExportSubmissionRow } from './types';

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

/**
 * Neutralizes spreadsheet formula injection (leading `=`, `+`, `-`, `@`, `\t`, `\r`)
 * and formats a single value according to RFC 4180.
 */
export function formatCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  if (FORMULA_PREFIX_RE.test(text)) {
    text = `'${text}`;
  }
  if (text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Encodes headers and rows into RFC 4180 UTF-8 CSV (CRLF line endings, no BOM).
 */
export function toRfc4180Csv(
  headers: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const lines = [headers.map((h) => formatCsvCell(h)).join(',')];
  for (const row of rows) {
    lines.push(row.map((cell) => formatCsvCell(cell)).join(','));
  }
  return lines.join('\r\n');
}

function padAliasIndex(index: number, total: number): string {
  const width = Math.max(2, String(total).length);
  return String(index + 1).padStart(width, '0');
}

/**
 * Builds a UTF-8 RFC 4180 Gradebook CSV for battle results with optional PII de-identification.
 */
export function buildGradebookCsv(
  rows: readonly ExportSubmissionRow[],
  options?: { deidentified?: boolean; questions?: readonly ExportQuestion[] },
): string {
  const deidentified = options?.deidentified === true;
  const headers = [
    'Rank',
    'Gladiator ID',
    'Name',
    'Email',
    'Score',
    'Correct',
    'Answered',
    'Total Questions',
    'Accuracy %',
    'Status',
    'Violations',
  ];

  const questionList = options?.questions ?? [];
  questionList.forEach((_, idx) => {
    headers.push(`Q${idx + 1} Answer`);
    headers.push(`Q${idx + 1} Correct`);
  });

  const csvRows = rows.map((row, idx) => {
    const alias = padAliasIndex(idx, rows.length);
    const gladiatorId = deidentified ? `anon-${alias}` : row.gladiatorId;
    const gladiatorName = deidentified ? `Gladiator-${alias}` : row.gladiatorName;
    const email = deidentified ? '' : (row.email ?? '');

    const totalQ = row.totalQuestions ?? questionList.length;
    const accuracy =
      typeof row.accuracyPercent === 'number'
        ? row.accuracyPercent
        : row.answeredCount && row.answeredCount > 0 && typeof row.correctCount === 'number'
          ? Math.round((row.correctCount / row.answeredCount) * 100)
          : 0;

    const cells: unknown[] = [
      row.rank ?? idx + 1,
      gladiatorId,
      gladiatorName,
      email,
      row.score,
      row.correctCount ?? 0,
      row.answeredCount ?? 0,
      totalQ,
      accuracy,
      row.status ?? '',
      row.violationsCount ?? 0,
    ];

    if (questionList.length > 0) {
      const answerByQ = new Map(
        (row.answers ?? []).map((ans) => [ans.questionId, ans]),
      );
      for (const q of questionList) {
        const ans = q.id ? answerByQ.get(q.id) : undefined;
        cells.push(ans?.answerGiven ?? '');
        cells.push(ans ? (ans.correct ? 'true' : 'false') : '');
      }
    }

    return cells;
  });

  return toRfc4180Csv(headers, csvRows);
}

/**
 * Explicit allowlist of safe user fields permitted in executive exports.
 * Arbitrary/internal/secret fields (tokens, password hashes, flags, custom internals) are excluded.
 */
export const USER_EXPORT_ALLOWLIST = [
  'displayName',
  'name',
  'email',
  'role',
  'institution_domain',
  'department',
  'disabled',
  'deleted',
  'mustChangePassword',
  'onboarding_complete',
  'createdAt',
  'lastActive',
  'updatedAt',
] as const;

export type UserExportMode = 'standard' | 'deidentified';

/**
 * Sanitizes a single Firestore `users/{uid}` document using `USER_EXPORT_ALLOWLIST`.
 * When `mode === 'deidentified'`, masks PII (`id`, `displayName`, `name`, `email`).
 */
export function sanitizeUserExportRow(
  uid: string,
  data: Record<string, unknown>,
  options?: { mode?: UserExportMode; index?: number; total?: number },
): Record<string, unknown> {
  const mode = options?.mode ?? 'standard';
  const alias = padAliasIndex(options?.index ?? 0, options?.total ?? 1);
  const out: Record<string, unknown> = {
    id: mode === 'deidentified' ? `user-${alias}` : uid,
  };

  for (const field of USER_EXPORT_ALLOWLIST) {
    if (!Object.prototype.hasOwnProperty.call(data, field)) continue;
    if (mode === 'deidentified') {
      if (field === 'email') {
        out[field] = `user-${alias}@redacted.invalid`;
        continue;
      }
      if (field === 'displayName' || field === 'name') {
        out[field] = `User-${alias}`;
        continue;
      }
    }
    const val = data[field];
    if (val && typeof (val as { toMillis?: () => number }).toMillis === 'function') {
      out[field] = (val as { toMillis: () => number }).toMillis();
    } else if (val !== undefined) {
      out[field] = val;
    }
  }

  return out;
}

/**
 * Sanitizes `battles` summary docs inside analytics export when de-identified mode is enabled.
 */
export function sanitizeBattleForAnalytics(
  quizId: string,
  data: Record<string, unknown>,
  options?: { mode?: UserExportMode; creatorAliasMap?: ReadonlyMap<string, string> },
): Record<string, unknown> {
  const mode = options?.mode ?? 'standard';
  const createdByRaw = typeof data.created_by === 'string' ? data.created_by : '';
  const createdBy =
    mode === 'deidentified' && createdByRaw
      ? (options?.creatorAliasMap?.get(createdByRaw) ?? 'user-redacted')
      : createdByRaw || null;

  return {
    id: quizId,
    title: data.title ?? null,
    status: data.status ?? null,
    category: data.category ?? null,
    difficulty: data.difficulty ?? null,
    battle_mode: data.battle_mode ?? null,
    question_count: data.question_count ?? 0,
    participantCount: data.participantCount ?? 0,
    created_by: createdBy,
    created_at: data.created_at ?? null,
    ended_at: data.ended_at ?? data.finished_at ?? null,
  };
}

/**
 * Explicit allowlist of safe `question_bank` fields permitted in executive exports.
 */
export const QUESTION_BANK_EXPORT_ALLOWLIST = [
  'text',
  'title',
  'options',
  'correctAnswerIndex',
  'explanation',
  'category',
  'subject',
  'difficulty',
  'tags',
  'source',
  'setStatus',
  'institution_domain',
  'createdBy',
  'createdAt',
  'updatedAt',
] as const;

/**
 * Explicit allowlist of safe `quizzes` fields permitted in executive exports.
 */
export const BATTLE_EXPORT_ALLOWLIST = [
  'title',
  'status',
  'category',
  'difficulty',
  'battle_mode',
  'question_count',
  'participantCount',
  'allowed_gladiator_domain',
  'source',
  'practice_date',
  'tournamentId',
  'created_by',
  'created_at',
  'started_at',
  'ended_at',
  'finished_at',
  'abandoned_at',
] as const;

/**
 * Explicit allowlist of safe `auditLogs` fields permitted in executive exports.
 */
export const AUDIT_LOG_EXPORT_ALLOWLIST = [
  'timestamp',
  'actor',
  'actorRole',
  'action',
  'target',
  'metadata',
] as const;

const AUDIT_SECRET_KEY_RE =
  /(?:password|passwd|secret|token|apikey|api_key|privatekey|private_key|authorization|cookie|credential)/i;

const AUDIT_PII_KEY_RE =
  /(?:email|displayname|display_name|^name$|studentname|student_name|phone|ipaddress|ip_address|^ip$|participants|^uid$|userid|user_id|invitedby|invited_by|^actor$|targetuid|target_uid|targetemail|target_email)/i;

const EMAIL_LIKE_VALUE_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const USER_TARGET_AUDIT_ACTIONS = new Set([
  'commander_created',
  'gladiator_created',
  'commander_disabled',
  'commander_enabled',
  'password_reset',
  'commander_renamed',
  'role_changed',
  'commander_domain_updated',
  'user_created',
  'user_updated',
  'user_deleted',
  'gladiator_deleted',
]);

function normalizeExportValue(val: unknown): unknown {
  if (val && typeof (val as { toMillis?: () => number }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  return val;
}

function sanitizeAuditMetadata(
  raw: unknown,
  mode: UserExportMode,
  creatorAliasMap?: ReadonlyMap<string, string>,
  depth = 0,
): unknown {
  if (depth > 6) return '[truncated]';
  const normalized = normalizeExportValue(raw);
  if (normalized === null || normalized === undefined) return normalized;
  if (typeof normalized === 'string') {
    if (mode !== 'deidentified') return normalized;
    if (creatorAliasMap?.has(normalized)) {
      return creatorAliasMap.get(normalized)!;
    }
    return normalized.replace(EMAIL_LIKE_VALUE_RE, '[redacted-email]');
  }
  if (typeof normalized !== 'object') return normalized;
  if (Array.isArray(normalized)) {
    return normalized.map((item) => sanitizeAuditMetadata(item, mode, creatorAliasMap, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(normalized as Record<string, unknown>)) {
    if (AUDIT_SECRET_KEY_RE.test(key)) continue;
    if (mode === 'deidentified' && AUDIT_PII_KEY_RE.test(key)) continue;
    out[key] = sanitizeAuditMetadata(value, mode, creatorAliasMap, depth + 1);
  }
  return out;
}

/**
 * Sanitizes a `question_bank/{id}` document using `QUESTION_BANK_EXPORT_ALLOWLIST`.
 */
export function sanitizeQuestionBankExportRow(
  id: string,
  data: Record<string, unknown>,
  options?: { mode?: UserExportMode; creatorAliasMap?: ReadonlyMap<string, string> },
): Record<string, unknown> {
  const mode = options?.mode ?? 'standard';
  const out: Record<string, unknown> = { id };
  for (const field of QUESTION_BANK_EXPORT_ALLOWLIST) {
    if (!Object.prototype.hasOwnProperty.call(data, field)) continue;
    const rawVal = data[field];
    if (rawVal === undefined) continue;
    if (mode === 'deidentified' && field === 'createdBy' && typeof rawVal === 'string' && rawVal) {
      out[field] = options?.creatorAliasMap?.get(rawVal) ?? 'user-redacted';
      continue;
    }
    out[field] = normalizeExportValue(rawVal);
  }
  return out;
}

/**
 * Sanitizes a `quizzes/{quizId}` document using `BATTLE_EXPORT_ALLOWLIST`.
 */
export function sanitizeBattleExportRow(
  id: string,
  data: Record<string, unknown>,
  options?: { mode?: UserExportMode; creatorAliasMap?: ReadonlyMap<string, string> },
): Record<string, unknown> {
  const mode = options?.mode ?? 'standard';
  const out: Record<string, unknown> = { id };
  for (const field of BATTLE_EXPORT_ALLOWLIST) {
    if (!Object.prototype.hasOwnProperty.call(data, field)) continue;
    const rawVal = data[field];
    if (rawVal === undefined) continue;
    if (mode === 'deidentified' && field === 'created_by' && typeof rawVal === 'string' && rawVal) {
      out[field] = options?.creatorAliasMap?.get(rawVal) ?? 'user-redacted';
      continue;
    }
    out[field] = normalizeExportValue(rawVal);
  }
  return out;
}

/**
 * Sanitizes an `auditLogs/{id}` document using `AUDIT_LOG_EXPORT_ALLOWLIST`.
 */
export function sanitizeAuditLogExportRow(
  id: string,
  data: Record<string, unknown>,
  options?: { mode?: UserExportMode; creatorAliasMap?: ReadonlyMap<string, string> },
): Record<string, unknown> {
  const mode = options?.mode ?? 'standard';
  const action = typeof data.action === 'string' ? data.action.trim().toLowerCase() : '';
  const out: Record<string, unknown> = { id };
  for (const field of AUDIT_LOG_EXPORT_ALLOWLIST) {
    if (!Object.prototype.hasOwnProperty.call(data, field)) continue;
    const rawVal = data[field];
    if (rawVal === undefined) continue;
    if (mode === 'deidentified' && field === 'actor' && typeof rawVal === 'string' && rawVal) {
      out[field] = options?.creatorAliasMap?.get(rawVal) ?? 'user-redacted';
      continue;
    }
    if (mode === 'deidentified' && field === 'target' && typeof rawVal === 'string' && rawVal) {
      if (options?.creatorAliasMap?.has(rawVal)) {
        out[field] = options.creatorAliasMap.get(rawVal)!;
      } else if (USER_TARGET_AUDIT_ACTIONS.has(action)) {
        out[field] = 'user-redacted';
      } else {
        out[field] = rawVal.replace(EMAIL_LIKE_VALUE_RE, '[redacted-email]');
      }
      continue;
    }
    if (field === 'metadata') {
      out[field] = sanitizeAuditMetadata(rawVal, mode, options?.creatorAliasMap);
      continue;
    }
    out[field] = normalizeExportValue(rawVal);
  }
  return out;
}

/**
 * Builds the sanitized analytics export payload array (users always allowlisted, PII masked if de-identified).
 */
export function sanitizeAnalyticsExportPayload(
  usersInput: ReadonlyArray<{ id: string; data: Record<string, unknown> }>,
  battlesInput: ReadonlyArray<{ id: string; data: Record<string, unknown> }>,
  exportedAt: string,
  options?: { mode?: UserExportMode },
): Array<{ users: string; battles: string; exportedAt: string; mode: UserExportMode }> {
  const mode = options?.mode ?? 'standard';
  const creatorAliasMap = new Map<string, string>();
  const totalUsers = usersInput.length;

  const users = usersInput.map((u, idx) => {
    const alias = padAliasIndex(idx, totalUsers);
    creatorAliasMap.set(u.id, `user-${alias}`);
    return sanitizeUserExportRow(u.id, u.data, { mode, index: idx, total: totalUsers });
  });

  const battles = battlesInput.map((b) =>
    sanitizeBattleForAnalytics(b.id, b.data, { mode, creatorAliasMap }),
  );

  return [
    {
      users: JSON.stringify(users),
      battles: JSON.stringify(battles),
      exportedAt,
      mode,
    },
  ];
}

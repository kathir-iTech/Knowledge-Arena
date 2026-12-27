export interface ExportQuestion {
  id?: string;
  name?: string;
  text: string;
  options: string[];
  correctIndices: number[];
  explanation?: string;
  difficulty?: string;
  tags?: string | string[];
  points?: number;
  category?: string;
}

export interface ExportBattle {
  quizId: string;
  title: string;
  category?: string;
  exportedAt?: string;
  questions: ExportQuestion[];
}

export interface ExportSubmissionAnswer {
  questionId: string;
  answerGiven: string;
  correct: boolean;
  pointsAwarded?: number;
  timeTakenSec?: number;
}

export interface ExportSubmissionRow {
  gladiatorId: string;
  gladiatorName: string;
  email?: string | null;
  score: number;
  rank?: number;
  correctCount?: number;
  answeredCount?: number;
  totalQuestions?: number;
  accuracyPercent?: number;
  violationsCount?: number;
  status?: string;
  answers?: ExportSubmissionAnswer[];
}

/**
 * Normalizes single-select or multi-select answer keys into deduplicated,
 * sorted, in-bounds option indices.
 */
export function normalizeCorrectIndices(
  optionCount: number,
  rawSingle?: unknown,
  rawMultiple?: unknown,
): number[] {
  const valid = new Set<number>();
  if (Array.isArray(rawMultiple)) {
    for (const v of rawMultiple) {
      if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < optionCount) {
        valid.add(v);
      }
    }
  }
  if (valid.size === 0 && typeof rawSingle === 'number' && Number.isInteger(rawSingle)) {
    if (rawSingle >= 0 && rawSingle < optionCount) {
      valid.add(rawSingle);
    }
  }
  return Array.from(valid).sort((a, b) => a - b);
}

/**
 * Normalizes string or array tags into a trimmed non-empty string list.
 */
export function normalizeExportTags(tags?: string | string[]): string[] {
  if (!tags) return [];
  if (Array.isArray(tags)) {
    return tags.map((t) => String(t ?? '').trim()).filter(Boolean);
  }
  return String(tags)
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

/**
 * Builds a filesystem-safe download filename stem.
 */
export function safeExportFilenameStem(raw: string, fallback = 'export'): string {
  const cleaned = String(raw || '')
    .replace(/[^\w\- ]+/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60);
  return cleaned || fallback;
}

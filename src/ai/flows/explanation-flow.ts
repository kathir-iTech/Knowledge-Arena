'use server';

import { z } from 'genkit';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { runExplanationGeneration, type ExplanationData } from '@/ai/internal/ai-handlers';

const ExplanationInputSchema = z.object({
  questionText: z.string().min(1).max(1000),
  options: z.array(z.string().max(300)).min(2).max(10),
  correctAnswer: z.string().max(300),
  correctOptionIndex: z.number().int().min(0).max(9),
  wrongAnswer: z.string().max(300),
  wrongOptionIndex: z.number().int().min(0).max(9),
  idToken: z.string().min(1),
});
export type ExplanationInput = z.infer<typeof ExplanationInputSchema>;
export type { ExplanationData };

export async function getExplanation(input: ExplanationInput): Promise<ExplanationData & { error?: string }> {
  const parsed = ExplanationInputSchema.safeParse(input);
  if (!parsed.success) {
    return { explanation: '', error: parsed.error.issues[0]?.message || 'Invalid input' };
  }
  const auth = await verifyFirebaseTokenWithAnyRole(parsed.data.idToken, ['gladiator', 'commander', 'executive']);
  if (!auth) {
    return { explanation: '', error: 'UNAUTHORIZED' };
  }
  const rl = await enforceRateLimit(`ai:explanation:${auth.uid}`, Limits.AI_EXPLANATION_PER_USER, {
    actor: auth.uid,
    actorRole: auth.role,
    target: 'explanation',
  });
  if (rl) {
    return { explanation: '', error: 'EXPLANATION_RATE_LIMITED' };
  }

  return runExplanationGeneration({
    questionText: parsed.data.questionText,
    options: parsed.data.options,
    correctAnswer: parsed.data.correctAnswer,
    correctOptionIndex: parsed.data.correctOptionIndex,
    wrongAnswer: parsed.data.wrongAnswer,
    wrongOptionIndex: parsed.data.wrongOptionIndex,
    uid: auth.uid,
    role: auth.role,
  });
}

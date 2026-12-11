'use server';

import { z } from 'genkit';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { runCopilotGeneration, type CopilotOutput } from '@/ai/internal/ai-handlers';

const CopilotInputSchema = z.object({
  userMessage: z.string().min(1).max(2000),
  questionContext: z.string().max(4000).optional(),
  titleContext: z.string().max(200).optional(),
  domain: z.string().max(80).optional(),
  difficulty: z.enum(['easy', 'moderate', 'hard']).optional(),
  idToken: z.string().min(1),
});
export type CopilotInput = z.infer<typeof CopilotInputSchema>;
export type { CopilotOutput };

export async function copilotAssist(input: CopilotInput): Promise<CopilotOutput & { error?: string }> {
  const parsed = CopilotInputSchema.safeParse(input);
  if (!parsed.success) {
    return { suggestion: '', generatedQuestion: null, error: parsed.error.issues[0]?.message || 'Invalid input' };
  }
  const auth = await verifyFirebaseTokenWithAnyRole(parsed.data.idToken, ['executive', 'commander']);
  if (!auth) {
    return { suggestion: '', generatedQuestion: null, error: 'UNAUTHORIZED' };
  }
  const rl = await enforceRateLimit(`ai:copilot:${auth.uid}`, Limits.AI_COPILOT_PER_USER, {
    actor: auth.uid,
    actorRole: auth.role,
    target: 'copilot',
  });
  if (rl) {
    return { suggestion: '', generatedQuestion: null, error: 'COPILOT_RATE_LIMITED' };
  }

  return runCopilotGeneration({
    userMessage: parsed.data.userMessage,
    questionContext: parsed.data.questionContext,
    titleContext: parsed.data.titleContext,
    domain: parsed.data.domain,
    difficulty: parsed.data.difficulty,
    uid: auth.uid,
    role: auth.role,
  });
}

'use server';

import { z } from 'genkit';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { runMindmapGeneration, type MindMapData } from '@/ai/internal/ai-handlers';

const MindMapInputSchema = z.object({
  quizTitle: z.string().min(1).max(200),
  questions: z.array(z.object({
    text: z.string().min(1).max(500),
    correctAnswer: z.string().max(250),
  })).min(1).max(60),
  idToken: z.string().min(1),
});
export type MindMapInput = z.infer<typeof MindMapInputSchema>;
export type { MindMapData };

export async function generateMindMap(input: MindMapInput): Promise<MindMapData & { error?: string }> {
  const parsed = MindMapInputSchema.safeParse(input);
  if (!parsed.success) {
    return { title: '', nodes: [], connections: [], error: parsed.error.issues[0]?.message || 'Invalid input' };
  }
  const auth = await verifyFirebaseTokenWithAnyRole(parsed.data.idToken, ['gladiator', 'commander', 'executive']);
  if (!auth) {
    return { title: '', nodes: [], connections: [], error: 'UNAUTHORIZED' };
  }
  const rl = await enforceRateLimit(`ai:mindmap:${auth.uid}`, Limits.AI_MINDMAP_PER_USER, {
    actor: auth.uid,
    actorRole: auth.role,
    target: 'mindmap',
  });
  if (rl) {
    return { title: '', nodes: [], connections: [], error: 'MINDMAP_RATE_LIMITED' };
  }

  return runMindmapGeneration({
    quizTitle: parsed.data.quizTitle,
    questions: parsed.data.questions,
    uid: auth.uid,
    role: auth.role,
  });
}

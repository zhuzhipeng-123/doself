import { z } from 'zod';
import { idSchema } from './index.js';
import type { Run } from './control.js';

export const dreamTaskId = 'dream-reading';
export const dreamScopeSchema = z.string().regex(/^[a-z0-9-]{1,100}$/);
export const dreamSettingsSchema = z.strictObject({ enabled: z.boolean(), autoMerge: z.boolean(), useModel: z.boolean(),
  dailyHour: z.number().int().min(0).max(23).nullable(), timezone: z.string().trim().min(1).max(75),
  days: z.number().int().min(1).max(180), limit: z.number().int().min(1).max(60),
});
export type DreamSettings = z.infer<typeof dreamSettingsSchema>;
export type DreamSettingsView = { scope: string; revision: number; settings: DreamSettings; modelAvailable: boolean };
export const dreamSettingsUpdateSchema = z.strictObject({ scope: dreamScopeSchema, revision: z.number().int().nonnegative(),
  settings: dreamSettingsSchema });
export const dreamModelOutputSchema = z.strictObject({ suggestions: z.array(z.strictObject({
  target: z.string().regex(/^m\d+$/), action: z.enum(['disable', 'correct']),
  cited: z.array(z.string().regex(/^m\d+$/)).min(1).max(10), reason: z.string().trim().min(1).max(1000),
  replacement: z.string().trim().min(1).max(3000).optional(),
}).refine(item => item.action !== 'correct' || Boolean(item.replacement), 'Correction needs replacement')).max(20) });
export type DreamModelOutput = z.infer<typeof dreamModelOutputSchema>;
export const dreamDecisionSchema = z.strictObject({ id: idSchema, action: z.enum(['approve', 'reject', 'undo']),
  explanation: z.string().trim().min(1).max(1200).optional(),
}).refine(input => input.action !== 'reject' || Boolean(input.explanation), 'Rejection needs an explanation');

export type DreamProposal = {
  id: string; runId: string; taskId: string; memoryId: string; baseRevision: number; before: string;
  after: 'disabled' | 'corrected'; replacement?: string; source?: 'local' | 'model';
  risk: 'low' | 'review'; rationale: string; sources: string[];
  retainedMemoryId?: string;
  state: 'pending' | 'applied' | 'rejected' | 'reverted'; createdAt: string; decisionAt?: string;
  actor?: string; explanation?: string; appliedRevision?: number;
};

export type DreamRunResult = { source: 'local' | 'model'; count: number; invalid?: boolean; contextRef?: string };

export interface DreamPort {
  list(scope?: string): DreamProposal[];
  settings(scope?: string): DreamSettingsView;
  configure(input: z.infer<typeof dreamSettingsUpdateSchema>): DreamSettingsView;
  start(key: string, scope?: string): { run: Run; disposition: string };
  decide(input: z.infer<typeof dreamDecisionSchema>): DreamProposal;
}

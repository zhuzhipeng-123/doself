import { z } from 'zod';
import { idSchema } from './index.js';

export const agentCapability = 'agent-response@1';
export const agentSettingKey = 'agentTask';
export const agentTaskIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,79}$/);
export const agentHarnessSchema = z.enum(['direct', 'dsh', 'codex']);
export const agentSettingsSchema = z.strictObject({
  instruction: z.string().trim().min(1).max(2400),
  harness: agentHarnessSchema.optional(),
});
export const agentCreateSchema = agentSettingsSchema.extend({ taskId: agentTaskIdSchema,
  title: idSchema.trim().min(1).max(100) });
export const agentUpdateSchema = agentCreateSchema.omit({ taskId: true }).extend({ expectedRevision: z.number().int().positive() });
export const agentReplySchema = z.strictObject({ answer: z.string().trim().min(1).max(4000) });
export type AgentSettings = z.infer<typeof agentSettingsSchema>;
export type AgentCreate = z.infer<typeof agentCreateSchema>;
export type AgentUpdate = z.infer<typeof agentUpdateSchema>;
export type AgentHarness = z.infer<typeof agentHarnessSchema>;
export type AgentReply = z.infer<typeof agentReplySchema>;
export type AgentExecution = { harness: AgentHarness; provider: string; model: string; configurationHash: string; modelPolicyRevision?: number };

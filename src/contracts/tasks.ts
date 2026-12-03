import { z } from 'zod';
import { DomainError } from './index.js';
import type { Plugin } from './index.js';
import { taskSpecSchema } from './control.js';
import type { Run, Task, TaskSpec } from './control.js';
import { automationSettingKey } from './automation.js';
import { agentSettingKey } from './agent-task.js';
import type { AgentCreate, AgentExecution, AgentUpdate } from './agent-task.js';
import { idSchema } from './index.js';

export const localTaskBindingKey = 'localModule';
export const taskScheduleSchema = z.strictObject({ hour: z.number().int().min(0).max(23), minute: z.number().int().min(0).max(59) });
export const localTaskBindingSchema = z.strictObject({
  pluginId: z.string(), version: z.string(), input: z.json(), daily: taskScheduleSchema.optional(),
});
export const localTaskSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  spec: taskSpecSchema.refine(spec => spec.kind === 'automation' && spec.steps.length <= 32 &&
    ![localTaskBindingKey, automationSettingKey, agentSettingKey].some(key => Object.hasOwn(spec.settings ?? {}, key))),
  input: z.json().optional(),
  daily: taskScheduleSchema.optional(),
});

export function localTaskBinding(spec: TaskSpec) {
  return localTaskBindingSchema.safeParse(spec.settings?.[localTaskBindingKey]).data;
}

export function boundedTaskJson(value: unknown) {
  try {
    const result = z.json().safeParse(value);
    if (result.success && Buffer.byteLength(JSON.stringify(result.data)) <= 64 * 1024) return result.data;
  } catch {
    // Recursive values may exceed the JSON parser's call stack.
  }
  throw new DomainError('INVALID_INPUT', '任务输入或输出必须是 64 KiB 以内的 JSON');
}

export type LocalTaskModule = { plugin: Plugin; tasks: z.infer<typeof localTaskSchema>[] };
export type TaskSummary = { task: Task; spec: TaskSpec; recent: Run[]; moduleLoaded?: boolean; isolationReady?: boolean;
  daily?: z.infer<typeof taskScheduleSchema>;
  agent?: { ready: boolean; harness?: AgentExecution['harness']; provider?: string; model?: string } };
export interface TaskCatalogPort {
  list(): TaskSummary[];
  createAgent(input: AgentCreate): TaskSummary;
  updateAgent(id: string, input: AgentUpdate): TaskSummary;
  start(id: string, key: string): { run: Run; disposition: string };
  setEnabled(id: string, enabled: boolean): TaskSummary;
}

export const plannerConfigSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  credentialEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
  taskIds: z.array(localTaskSchema.shape.id).min(1).max(32).refine(ids => new Set(ids).size === ids.length),
});
export const plannerStartSchema = z.strictObject({
  expectedRevision: z.number().int().positive(), slot: z.iso.date(), requestId: idSchema,
});
export interface PlannerTaskPort {
  list(taskIds: readonly string[]): Array<{ taskId: string; title: string; revision: number; slot: string; timezone: string }>;
  start(plannerId: string, taskId: string, input: z.infer<typeof plannerStartSchema>): {
    run: Pick<Run, 'id' | 'taskId' | 'revision' | 'state' | 'logicalSlot'>; disposition: string;
  };
}

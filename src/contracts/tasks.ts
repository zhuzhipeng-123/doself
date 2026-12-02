import { z } from 'zod';
import { DomainError } from './index.js';
import type { Plugin } from './index.js';
import { taskSpecSchema } from './control.js';
import type { Run, Task, TaskSpec } from './control.js';

export const localTaskBindingKey = 'localModule';
export const localTaskBindingSchema = z.strictObject({
  pluginId: z.string(), version: z.string(), input: z.json(),
});
export const localTaskSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  spec: taskSpecSchema.refine(spec => spec.kind === 'automation' && spec.steps.length <= 32 &&
    !Object.hasOwn(spec.settings ?? {}, localTaskBindingKey)),
  input: z.json().optional(),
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
export type TaskSummary = { task: Task; spec: TaskSpec; recent: Run[]; moduleLoaded?: boolean };
export interface TaskCatalogPort {
  list(): TaskSummary[];
  start(id: string, key: string): { run: Run; disposition: string };
  setEnabled(id: string, enabled: boolean): TaskSummary;
}

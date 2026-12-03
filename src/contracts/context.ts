import { z } from 'zod';
import type { MemoryScope } from './memory.js';

export const contextRevisionSchema = z.number().int().nonnegative();
export const configuredContextModuleSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  source: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(8000),
  enabled: z.boolean(),
  required: z.boolean(),
});
export type ConfiguredContextModule = z.infer<typeof configuredContextModuleSchema>;

const reason = z.string().trim().min(1).max(500);
export const contextConfigureSchema = z.strictObject({
  expectedRevision: contextRevisionSchema,
  modules: z.array(configuredContextModuleSchema).max(16),
  reason,
});
export const contextRestoreSchema = z.strictObject({
  expectedRevision: contextRevisionSchema,
  revision: contextRevisionSchema,
  reason,
});
export type ContextConfigure = z.infer<typeof contextConfigureSchema>;
export type ContextRestore = z.infer<typeof contextRestoreSchema>;

export type ContextRevisionInfo = { taskId: string; revision: number; at?: string; author?: string; reason?: string;
  restoredFrom?: number };
export type ContextRevision = ContextRevisionInfo & { modules: ConfiguredContextModule[] };
export type ContextDiff = { taskId: string; from: number; to: number; orderBefore: string[]; orderAfter: string[];
  changes: { id: string; before?: ConfiguredContextModule; after?: ConfiguredContextModule }[] };

export type ContextModule = { id: string; revision: number; source: string; scope: MemoryScope; body: string };
export type ContextModuleRef = Pick<ContextModule, 'id' | 'revision'>;
export type ContextOmission = ContextModuleRef & {
  reason: 'scope' | 'duplicate' | 'budget' | 'disabled' | 'authorization'; equivalent?: ContextModuleRef;
};
export type ContextAssemblyInput = { taskId: string; readGlobal: boolean; modules: readonly ContextModule[];
  mandatory: readonly string[]; tokenBudget: number; countTokens: (body: string) => number };
export type ContextSnapshot = { version: 1; taskId: string; tokenBudget: number; tokens: number;
  selected: (ContextModuleRef & { source: string; hash: string })[]; omitted: ContextOmission[];
  contentHash: string; transport: 'unknown' };
export type ContextBinding = { taskId: string; runId: string; revision: number };
export type RunContextSnapshot = ContextBinding & { digest: string; snapshot: ContextSnapshot };

export interface ContextStore {
  transaction<T>(work: () => T): T;
  get(taskId: string, revision?: number): ContextRevision | undefined;
  history(taskId: string): ContextRevisionInfo[];
  append(value: ContextRevision): void;
  binding(runId: string): ContextBinding | undefined;
  bind(value: ContextBinding): void;
  record(value: RunContextSnapshot): void;
  snapshots(taskId: string, runId: string): RunContextSnapshot[];
}

export interface ContextConfigurationPort {
  current(taskId: string): ContextRevision;
  history(taskId: string): ContextRevisionInfo[];
  read(taskId: string, revision: number): ContextRevision;
  diff(taskId: string, from: number, to: number): ContextDiff;
  configure(taskId: string, value: ContextConfigure): ContextRevision;
  restore(taskId: string, value: ContextRestore): ContextRevision;
  snapshots(taskId: string, runId: string): RunContextSnapshot[];
}

import { z } from 'zod';
import { idSchema } from './index.js';

export const memoryScopeSchema = z.union([
  z.strictObject({ kind: z.literal('global') }),
  z.strictObject({ kind: z.literal('task'), taskId: idSchema }),
]);
export type MemoryScope = z.infer<typeof memoryScopeSchema>;

export const memoryClaimSchema = z.strictObject({
  kind: z.enum(['explicit', 'observation', 'inference', 'hypothesis']),
  body: z.string().trim().min(1).max(16_000),
  sources: z.array(idSchema).min(1).max(40),
});
export type MemoryClaim = z.infer<typeof memoryClaimSchema>;

export type MemoryAccess = Readonly<{ principal: string; taskId: string; readGlobal: boolean; writeGlobal: boolean }>;
export type MemoryStatus = 'active' | 'disabled' | 'deleted';
export type MemoryRevision = MemoryClaim & {
  id: string;
  scope: MemoryScope;
  revision: number;
  status: MemoryStatus;
  author: string;
  at: string;
  restoredFrom?: number;
};

export const memoryRetrieverSchema = z.enum(['scan', 'trigram']);
export type MemoryRetriever = z.infer<typeof memoryRetrieverSchema>;

export interface MemoryStore {
  transaction<T>(work: () => T): T;
  get(access: MemoryAccess, id: string, revision?: number): MemoryRevision | undefined;
  heads(access: MemoryAccess): MemoryRevision[];
  matchingHeads?(access: MemoryAccess, needle: string): MemoryRevision[] | undefined;
  append(value: MemoryRevision): void;
}
export interface MemoryReviewPort {
  read(access: MemoryAccess, id: string, revision?: number): MemoryRevision;
  search(access: MemoryAccess, query?: string, includeInactive?: boolean): MemoryRevision[];
  setStatus(access: MemoryAccess, id: string, baseRevision: number, status: 'disabled' | 'deleted',
    record?: (value: MemoryRevision) => void): MemoryRevision;
  correct(access: MemoryAccess, id: string, baseRevision: number, claim: MemoryClaim,
    record?: (value: MemoryRevision) => void): MemoryRevision;
  restore(access: MemoryAccess, id: string, baseRevision: number, revision: number,
    record?: (value: MemoryRevision) => void): MemoryRevision;
}

const version = z.number().int().positive();
export const memoryChangeSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('add'), claim: memoryClaimSchema }),
  z.strictObject({ action: z.literal('correct'), id: idSchema, baseRevision: version, claim: memoryClaimSchema }),
  z.strictObject({ action: z.enum(['disable', 'delete']), id: idSchema, baseRevision: version }),
  z.strictObject({ action: z.literal('restore'), id: idSchema, baseRevision: version, revision: version }),
]);
export type MemoryChange = z.infer<typeof memoryChangeSchema>;

export interface MemoryHttpPort {
  list(scope: string, query: string): MemoryRevision[];
  previous(scope: string, id: string, revision: number): MemoryRevision;
  change(scope: string, input: MemoryChange): MemoryRevision;
}

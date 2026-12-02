import { z } from 'zod';
import { idSchema } from './index.js';
import type { ReadingEditionPolicy, ReadingIsolationBinding } from './reading.js';
import type { Run, Task, TaskSpec } from './control.js';

export const studioTargetSchema = z.strictObject({
  taskId: idSchema,
  baseRevision: z.number().int().positive(),
});
export const studioMessageSchema = studioTargetSchema.extend({
  requestId: idSchema,
  text: z.string().trim().min(1).max(8000),
});
export type StudioTarget = z.infer<typeof studioTargetSchema> & { title: string; enabled: boolean };
export type StudioSession = {
  id: string;
  target: StudioTarget;
  createdAt: string;
  status: 'needs_model_configuration' | 'model_ready';
  messages: Array<{ id: string; text: string; at: string }>;
};

export interface StudioStore {
  transaction<T>(work: () => T): T;
  get(id: string): StudioSession | undefined;
  save(session: StudioSession): void;
}

export interface StudioPort {
  targets(query: string): StudioTarget[];
  create(input: unknown): StudioSession;
  session(id: string): StudioSession;
  append(id: string, input: unknown): StudioSession;
}

export const studioDevelopSchema = studioTargetSchema.extend({ requestId: idSchema });
export type StudioNativeTurn = { adapter: 'dsh' | 'codex'; sessionId: string; resumed: boolean; evidenceRef: string;
  exitCode: number; nativeSeq?: number; previousTurnSeq?: number; version?: string; eventCount?: number; };
export type StudioProviderReceipt = { policy?: ReadingEditionPolicy; provider: string; model: string;
  contextRef: string; usageTokens: number | null; requestRef?: string; };
export type StudioDevelopmentJob = { sessionId: string; taskId: string; baseRevision: number; configurationHash: string;
  messages: Array<{ id: string; text: string }>; candidateId?: string; receipt?: StudioProviderReceipt; native?: StudioNativeTurn };
export interface StudioDevelopmentPort {
  develop(sessionId: string, input: z.infer<typeof studioDevelopSchema>): Promise<{ run: Run; candidate?: StudioChange }>;
  prepareCandidate(sessionId: string, input: unknown): Promise<StudioChange>;
}

export const studioDecisionSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  candidateDigest: idSchema,
  evidenceRef: idSchema,
});
export type StudioDecision = z.infer<typeof studioDecisionSchema>;
export type StudioEvaluationCase = { name: string; baseline: string[]; proposed: string[]; passed: boolean };
export type StudioEvaluation = {
  ref: string;
  fixture: string;
  fixtureDigest: string;
  implementationDigest: string;
  lockDigest: string;
  passed: boolean;
  cases: StudioEvaluationCase[];
};
export type StudioCandidate = {
  id: string;
  sessionId: string;
  taskId: string;
  baseRevision: number;
  createdAt: string;
  digest: string;
  baseline: ReadingEditionPolicy;
  proposed: ReadingEditionPolicy;
  isolation?: StudioIsolationEvidence;
  evaluation: StudioEvaluation;
};
export type StudioIsolationEvidence = ReadingIsolationBinding & { developmentRef: string; evaluationRef: string; fixtureRef: string };
export type StudioRelease = {
  operation: 'approve' | 'rollback';
  candidateId: string;
  taskId: string;
  fromRevision: number;
  revision: number;
  candidateDigest: string;
  evidenceRef: string;
  actor: string;
  at: string;
};
export type StudioChange = StudioCandidate & { releases: StudioRelease[]; activeRevision: number };

export interface StudioReleaseStore {
  transaction<T>(work: () => T): T;
  candidate(id: string): StudioCandidate | undefined;
  candidates(sessionId: string): StudioCandidate[];
  saveCandidate(candidate: StudioCandidate): void;
  decisions(candidateId: string): StudioRelease[];
  saveDecision(release: StudioRelease): void;
}

export interface StudioTaskRevisions {
  task(id: string): Task;
  taskRevision(id: string, revision: number): TaskSpec;
  changeTask(id: string, expectedRevision: number, input: unknown, record: (task: Readonly<Task>) => void): Task;
}

export interface StudioReleasePort {
  list(sessionId: string): StudioChange[];
  prepare(sessionId: string, input: unknown, record?: (candidate: StudioCandidate) => void, isolation?: StudioIsolationEvidence): StudioChange;
  approve(id: string, input: unknown): StudioRelease;
  rollback(id: string, input: unknown): StudioRelease;
}

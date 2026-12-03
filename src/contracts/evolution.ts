import { z } from 'zod';
import { capabilityRefSchema, idSchema } from './index.js';
import type { StudioChange } from './studio.js';

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const revisionSchema = z.number().int().positive();
const rateSchema = z.number().int().min(0).max(10_000);
const splitSchema = z.enum(['replay', 'holdout']);
const feedbackKindSchema = z.enum(['positive', 'negative', 'correction']);
export const runFeedbackInputSchema = z.strictObject({
  requestId: idSchema, kind: feedbackKindSchema, note: z.string().trim().min(1).max(1000).optional(),
});
export type RunFeedbackInput = z.infer<typeof runFeedbackInputSchema>;
export const runFeedbackSchema = runFeedbackInputSchema.extend({
  id: idSchema, taskId: idSchema, runId: idSchema, revision: revisionSchema, evidenceRef: idSchema, at: z.iso.datetime(),
});
export type RunFeedback = z.infer<typeof runFeedbackSchema>;
const targetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('task'), taskId: idSchema }),
  z.strictObject({ kind: z.literal('capability'), taskId: idSchema, capabilityId: capabilityRefSchema }),
]);
const caseSchema = z.strictObject({
  id: idSchema, taskId: idSchema, split: splitSchema, input: z.json(), expected: z.json(),
});
const runSourceSchema = z.strictObject({
  taskId: idSchema, runId: idSchema, evidenceRef: idSchema,
  outcome: z.enum(['succeeded', 'failed']),
  feedback: z.strictObject({ id: idSchema, kind: feedbackKindSchema }).optional(),
});
const datasetSchema = z.strictObject({
  cases: z.array(caseSchema).min(2).max(4_096), minCandidateBps: rateSchema, maxRegressionBps: rateSchema,
});
export const evolutionInputSchema = z.strictObject({
  target: targetSchema,
  hypothesis: z.string().trim().min(1).max(2_000),
  sources: z.array(runSourceSchema).min(1).max(100),
  baseline: z.strictObject({ revision: revisionSchema, implementationDigest: digestSchema }),
  candidate: z.strictObject({ id: idSchema, implementationDigest: digestSchema, studioEvidenceRef: idSchema }),
  dataset: datasetSchema,
});
export type EvolutionInput = z.infer<typeof evolutionInputSchema>;

const taskRevisionSchema = z.strictObject({ taskId: idSchema, revision: revisionSchema });
export const evolutionInventorySchema = z.array(taskRevisionSchema.extend({
  evolutionEnabled: z.boolean(), capabilityIds: z.array(capabilityRefSchema),
}));
export type EvolutionTaskInventory = z.infer<typeof evolutionInventorySchema>[number];
export type EvolutionInventory = () => readonly EvolutionTaskInventory[];

export const evolutionPlanSchema = evolutionInputSchema.extend({
  version: z.literal(1), tasks: z.array(taskRevisionSchema).min(1), datasetDigest: digestSchema, digest: digestSchema,
});
export type EvolutionPlan = z.infer<typeof evolutionPlanSchema>;

const runEvidenceSchema = z.strictObject({
  implementationDigest: digestSchema, evidenceRef: idSchema,
  usageTokens: z.number().int().nonnegative().nullable(),
  cost: z.strictObject({ currency: z.string().regex(/^[A-Z]{3}$/), micros: z.number().int().nonnegative() }).nullable(),
});
export const evolutionExecutionSchema = runEvidenceSchema.extend({ value: z.json() });
export type EvolutionExecution = z.infer<typeof evolutionExecutionSchema>;
export type EvolutionExecutor = (request: {
  side: 'baseline' | 'candidate'; implementationDigest: string;
  taskId: string; revision: number; input: z.infer<typeof caseSchema>['input'];
}) => Promise<EvolutionExecution>;

const caseResultSchema = z.strictObject({
  id: idSchema, baseline: runEvidenceSchema.extend({ matched: z.boolean() }),
  candidate: runEvidenceSchema.extend({ matched: z.boolean() }),
});
const taskResultsSchema = z.strictObject({
  taskId: idSchema, revision: revisionSchema, split: splitSchema, sampleCount: z.number().int().positive(),
  baselineMatches: z.number().int().nonnegative(), candidateMatches: z.number().int().nonnegative(), passed: z.boolean(),
});
export const evolutionReportSchema = z.strictObject({
  planDigest: digestSchema, datasetDigest: digestSchema, passed: z.boolean(),
  cases: z.array(caseResultSchema), tasks: z.array(taskResultsSchema), digest: digestSchema,
});
export type EvolutionReport = z.infer<typeof evolutionReportSchema>;
export type EvolutionStudioChange = Pick<StudioChange, 'id' | 'taskId' | 'baseRevision' | 'digest' | 'releases' | 'activeRevision'> &
  { evaluation: Pick<StudioChange['evaluation'], 'ref' | 'passed'> };
export const evolutionApprovalEvidenceSchema = z.strictObject({
  taskId: idSchema, revision: revisionSchema, candidateId: idSchema, candidateDigest: digestSchema, studioEvidenceRef: idSchema,
  planDigest: digestSchema, reportDigest: digestSchema,
});
export type EvolutionApprovalEvidence = z.infer<typeof evolutionApprovalEvidenceSchema>;

export const evolutionRuleSchema = evolutionInputSchema.pick({ hypothesis: true, dataset: true }).extend({
  taskId: idSchema, enabled: z.boolean(),
  sourceRunIds: z.array(idSchema).max(100).refine(ids => new Set(ids).size === ids.length),
}).refine(rule => rule.dataset.cases.every(sample => sample.taskId === rule.taskId), '规则样本必须属于目标任务');
export type EvolutionRule = z.infer<typeof evolutionRuleSchema>;
export type EvolutionRuleRevision = { revision: number; rule: EvolutionRule };
export type EvolutionPlanSummary = { taskId: string; title: string; revision: number; enabled: boolean };
export const evolutionPlanActivationSchema = z.strictObject({ revision: revisionSchema, enabled: z.boolean() });
export type EvolutionPlanActivation = z.infer<typeof evolutionPlanActivationSchema>;
export type EvolutionStoredPlan = { ruleRevision: number; plan: EvolutionPlan };

export type EvolutionCandidate = EvolutionStudioChange & { baselineImplementationDigest: string };
export type EvolutionHost = {
  candidate(id: string): EvolutionCandidate | undefined;
  inventory(): readonly (Omit<EvolutionTaskInventory, 'evolutionEnabled'> & { enabled: boolean; title: string })[];
  sources(rule: EvolutionRule): EvolutionInput['sources'];
  execute(candidateId: string, request: Parameters<EvolutionExecutor>[0]): ReturnType<EvolutionExecutor>;
};

export type EvolutionEvidenceView = {
  candidateId: string; taskId: string; baseRevision: number; ruleRevision: number;
  planDigest: string; datasetDigest: string; hypothesis: string; sources: EvolutionInput['sources'];
  report?: EvolutionReport; approval?: EvolutionApprovalEvidence;
};

export interface EvolutionStore {
  transaction<T>(work: () => T): T;
  rule(taskId: string): EvolutionRuleRevision | undefined;
  saveRule(entry: EvolutionRuleRevision): void;
  plan(candidateId: string): EvolutionStoredPlan | undefined;
  savePlan(entry: EvolutionStoredPlan): void;
  report(candidateId: string): EvolutionReport | undefined;
  saveReport(candidateId: string, report: EvolutionReport): void;
  approval(candidateId: string): EvolutionApprovalEvidence | undefined;
  saveApproval(approval: EvolutionApprovalEvidence): void;
  feedback(runId: string, requestId?: string): RunFeedback | undefined;
  saveFeedback(feedback: RunFeedback): void;
}

export interface EvolutionService {
  registerRule(input: unknown, options?: { preserveActivation: boolean }): EvolutionRuleRevision;
  listPlans(): EvolutionPlanSummary[];
  setPlanActivation(taskId: string, input: EvolutionPlanActivation): EvolutionPlanSummary;
  prepare(candidateId: string): Promise<EvolutionEvidenceView | undefined>;
  assertReady(candidateId: string): void;
  recordApproval(candidateId: string): EvolutionApprovalEvidence | undefined;
  evidence(candidateId: string): EvolutionEvidenceView | undefined;
  state(candidateId: string): { required: boolean; stale: boolean; evidence: EvolutionEvidenceView | null };
}

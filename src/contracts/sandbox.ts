import { z } from 'zod';

export const candidatePhases = ['development', 'evaluation', 'execution'] as const;
export type CandidatePhase = typeof candidatePhases[number];
export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const sandboxIdentitySchema = z.strictObject({
  platform: z.literal('win32'), architecture: z.literal('x64'), release: z.string().min(1),
  runtimeHash: sha256Schema, launcherHash: sha256Schema, workerHash: sha256Schema,
});
export type SandboxIdentity = z.infer<typeof sandboxIdentitySchema>;

const phaseEvidence = <T extends CandidatePhase>(phase: T) => z.strictObject({
  phase: z.literal(phase), fixtureHash: sha256Schema, evidenceHash: sha256Schema,
  blockedProtectedRead: z.literal(true), blockedProtectedWrite: z.literal(true), blockedBundleWrite: z.literal(true),
  blockedNetwork: z.literal(true), workspaceWritable: z.literal(true),
});
export const sandboxEvidenceSchema = z.strictObject({
  version: z.literal(1), at: z.iso.datetime(), identity: sandboxIdentitySchema,
  phases: z.tuple([phaseEvidence('development'), phaseEvidence('evaluation'), phaseEvidence('execution')]),
});
export type SandboxEvidence = z.infer<typeof sandboxEvidenceSchema>;

export type SandboxExecution = { phase: CandidatePhase; output: unknown; candidateHash: string; inputHash: string;
  evidenceHash: string; elapsedMs: number };

export interface CandidateSandbox {
  readonly environmentRef: string;
  run(phase: CandidatePhase, source: string, input: z.infer<ReturnType<typeof z.json>>,
      options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<SandboxExecution>;
}

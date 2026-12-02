import { z } from 'zod';
import { capabilityRefSchema, errorSchema, idSchema, utcSchema } from './index.js';
import type { RunEvent } from './index.js';
import { interactionInputSchema, interactionTargetSchema } from './interaction.js';
import type { InteractionInput } from './interaction.js';

export const taskSpecSchema = z.strictObject({
  title: idSchema,
  kind: z.enum(['automation', 'agent']),
  timezone: idSchema,
  steps: z.array(z.strictObject({
    id: idSchema,
    kind: z.enum(['deterministic', 'model', 'harness']),
    capability: capabilityRefSchema,
  })).min(1),
  modelBudget: z.number().int().nonnegative(),
  settings: z.record(z.string(), z.json()).optional(),
}).refine(spec => spec.kind === 'agent' ||
  (spec.modelBudget === 0 && spec.steps.every(step => step.kind === 'deterministic')),
{ message: 'Automation requires deterministic steps and zero model budget' });
export type TaskSpec = z.infer<typeof taskSpecSchema>;
export type Task = { id: string; revision: number; enabled: boolean };

export const startSchema = z.strictObject({
  taskId: idSchema,
  triggerId: idSchema,
  principal: idSchema,
  cause: idSchema,
  idempotencyKey: idSchema,
  logicalSlot: idSchema.optional(),
  parentRunId: idSchema.optional(),
  hop: z.number().int().min(0).max(8),
  deadline: utcSchema.optional(),
});
export type StartRun = z.infer<typeof startSchema>;

export const leaseSchema = z.strictObject({
  runId: idSchema,
  workerId: idSchema,
  attempt: z.number().int().positive(),
  leaseEpoch: z.number().int().positive(),
  expectedSeq: z.number().int().positive(),
});
export type Lease = z.infer<typeof leaseSchema>;
export type RunState = 'queued' | 'running' | 'waiting_user' | 'waiting_external' | 'paused' |
  'succeeded' | 'failed' | 'cancelled';

export type Run = {
  id: string;
  taskId: string;
  principal?: string;
  revision: number;
  state: RunState;
  stateVersion: number;
  bindings: TaskSpec;
  logicalSlot?: string;
  deadline?: string;
  createdAt: string;
  attempt: number;
  leaseEpoch: number;
  leaseUntil?: number;
  workerId?: string;
  reason?: string;
  checkpoint?: string;
  pendingEffect?: string;
  cancelRequested?: boolean;
  pauseRequested?: boolean;
  retryAt?: number;
  modelCalls: number;
  parentRunId?: string;
  hop: number;
};

const details = z.record(z.string(), z.json());
export const reportSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('checkpoint'), checkpoint: idSchema }),
  z.strictObject({ kind: z.literal('effect_pending'), effectId: idSchema }),
  z.strictObject({ kind: z.literal('effect_confirmed'), effectId: idSchema,
    origin: z.literal('provider').optional(), evidenceRef: idSchema.optional() }),
  z.strictObject({ kind: z.literal('model_requested'), profile: idSchema, effectId: idSchema.optional() }),
  z.strictObject({ kind: z.literal('event'), type: idSchema, data: details, evidenceRef: idSchema.optional(),
    origin: z.enum(['process', 'harness', 'provider', 'system', 'agent_report']).optional() }),
  z.strictObject({ kind: z.literal('succeeded'), data: details.optional() }),
  z.strictObject({ kind: z.literal('failed'), code: errorSchema.shape.code, retryable: z.boolean(),
    exitCode: z.number().int().optional(), data: details.optional() }),
  z.strictObject({ kind: z.literal('cancelled') }),
  z.strictObject({ kind: z.literal('wait'), interactionId: idSchema, principal: idSchema,
    expiresAt: utcSchema, continuation: idSchema, choices: z.array(z.json()).min(1).optional(),
    prompt: z.string().trim().min(1).max(400).optional(), input: interactionInputSchema.optional(),
    target: interactionTargetSchema.optional() }),
]);
export type Report = z.infer<typeof reportSchema>;

export const replySchema = z.strictObject({
  interactionId: idSchema, responseId: idSchema, principal: idSchema, value: z.json(),
  target: interactionTargetSchema.optional(),
});
export type Reply = z.infer<typeof replySchema>;
export type Interaction = {
  id: string;
  runId: string;
  principal: string;
  expiresAt: string;
  continuation: string;
  choices?: Reply['value'][];
  response?: Reply;
  state: 'open' | 'answered' | 'rejected' | 'expired' | 'cancelled';
  prompt?: string;
  input?: InteractionInput;
  target?: z.infer<typeof interactionTargetSchema>;
};
export type InteractionView = Pick<Interaction, 'id' | 'runId' | 'expiresAt' | 'choices' | 'state' | 'prompt' | 'input' | 'target'>;

export const commandSchema = z.strictObject({
  runId: idSchema,
  requestId: idSchema,
  expectedRevision: z.number().int().positive(),
  action: z.enum(['cancel', 'pause', 'resume']),
  reason: idSchema,
});
export type RunCommand = z.infer<typeof commandSchema>;

export interface ControlStore {
  transaction<T>(work: () => T): T;
  task(id: string): Task | undefined;
  tasks(): Task[];
  revision(taskId: string, revision: number): TaskSpec | undefined;
  saveTask(task: Task): void;
  saveRevision(taskId: string, revision: number, spec: TaskSpec): void;
  run(id: string): Run | undefined;
  runForSlot(taskId: string, slot: string): Run | undefined;
  hasRunning(taskId: string): boolean;
  runs(taskId?: string): Run[];
  saveRun(run: Run): void;
  events(runId: string, after?: number): RunEvent[];
  appendEvent(event: RunEvent): void;
  intent(key: string): { fingerprint: string; result: string } | undefined;
  saveIntent(key: string, fingerprint: string, result: string): void;
  interaction(id: string): Interaction | undefined;
  openInteraction(runId: string): Interaction | undefined;
  interactions(principal: string): Interaction[];
  saveInteraction(interaction: Interaction): void;
  saveInbound(inbound: Inbound): void;
  delivery(id: string): Delivery | undefined;
  deliveries(state?: Delivery['state']): Delivery[];
  saveDelivery(delivery: Delivery): void;
}

export type Delivery = {
  id: string;
  runId: string;
  payload: Reply['value'];
  state: 'pending' | 'sending' | 'accepted' | 'unknown' | 'failed';
  receipt?: string;
  reason?: string;
  claimedUntil?: number;
  claimRef?: string;
  attempt?: number;
  retryAt?: number;
  firstSentAt?: number;
  settlementRef?: string;
  clientRef?: string;
  visibleConfirmedAt?: string;
};

export const inboundSchema = z.strictObject({
  channel: idSchema, account: idSchema, remoteId: idSchema, payload: z.json(),
});
export type Inbound = z.infer<typeof inboundSchema>;

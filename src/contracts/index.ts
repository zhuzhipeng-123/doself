import { z } from 'zod';

export const API_MAJOR = 1;
export const idSchema = z.string().min(1).max(200);
export const utcSchema = z.iso.datetime({ offset: true });
export const capabilityRefSchema = z.string().regex(/^[a-z][a-z0-9.-]*@[1-9]\d*$/);
const pluginIdSchema = z.string().regex(/^[a-z][a-z0-9.-]*$/);

export const manifestSchema = z.strictObject({
  id: pluginIdSchema,
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/),
  apiMajor: z.number().int().positive(),
  entry: idSchema,
  provides: z.array(capabilityRefSchema),
  requires: z.array(pluginIdSchema),
  grants: z.array(capabilityRefSchema),
  ownedResources: z.array(idSchema),
});
export type Manifest = z.infer<typeof manifestSchema>;

export const errorSchema = z.strictObject({
  code: z.enum([
    'INVALID_INPUT', 'MISSING_DEP', 'INCOMPATIBLE', 'DENIED', 'CONFLICT', 'NOT_FOUND',
    'STALE_LEASE', 'RATE_LIMIT', 'TRANSIENT', 'TIMEOUT', 'BUDGET_EXCEEDED', 'OUTCOME_UNKNOWN',
  ]),
  retryable: z.boolean(),
  causeRef: idSchema.optional(),
  sanitizedMessage: z.string(),
});
export type DomainIssue = z.infer<typeof errorSchema>;

export class DomainError extends Error implements DomainIssue {
  readonly name = 'DomainError';
  constructor(
    readonly code: DomainIssue['code'],
    readonly sanitizedMessage: string,
    readonly retryable = false,
    readonly causeRef?: string,
  ) {
    super(sanitizedMessage);
  }
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new DomainError('INVALID_INPUT', issue ? `${issue.path.join('.') || 'input'}: ${issue.message}` : 'Invalid input');
  }
  return result.data;
}

export const eventSchema = z.strictObject({
  v: z.literal(API_MAJOR),
  eventId: idSchema,
  runId: idSchema,
  seq: z.number().int().positive(),
  attempt: z.number().int().nonnegative(),
  type: idSchema,
  at: utcSchema,
  traceId: idSchema,
  spanId: idSchema,
  parentSpanId: idSchema.optional(),
  origin: z.enum(['process', 'harness', 'provider', 'user', 'system', 'agent_report']),
  evidenceRef: idSchema.optional(),
  data: z.record(z.string(), z.json()),
});
export type RunEvent = z.infer<typeof eventSchema>;

export function jsonSchema(schema: z.ZodType) {
  return z.toJSONSchema(schema);
}

export type Disposer = () => void | Promise<void>;
export type CapabilityHandler = (input: unknown) => unknown;

export interface PluginScope {
  own(dispose: Disposer): void;
  on(event: string, listener: () => void): void;
  interval(listener: () => void, delay: number): void;
  provide(ref: string, handler: CapabilityHandler): void;
  call(ref: string, input: unknown): unknown;
}

export interface Plugin {
  manifest: Manifest;
  activate(scope: PluginScope): void | Promise<void>;
}

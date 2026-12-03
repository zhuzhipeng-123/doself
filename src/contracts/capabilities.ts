import { z } from 'zod';
import type { Run } from './control.js';

export const capabilityKindSchema = z.enum(['cli', 'skill', 'step']);
export type CapabilityKind = z.infer<typeof capabilityKindSchema>;
export type CapabilityEntry = {
  id: string;
  name: string;
  kind: CapabilityKind;
  version: string;
  description: string;
  usage: string;
  dependencies: string[];
  permissions: string[];
  referencedBy: string[];
  schema?: { input: object; output: object };
  canCheck: boolean;
  lastCheck?: { runId: string; state: Run['state'] };
  lastUsed?: { runId: string; at: string };
};

export type ModelProfile = {
  id: string;
  provider: string;
  model: string;
  transport: 'direct' | 'dsh' | 'codex';
  verified: boolean;
  credentialRef: string;
  guaranteedMaxUnits?: number;
};

export type MaterialKind = 'public' | 'collection' | 'memory' | 'chat' | 'studio' | 'news' | 'agent-instruction';
export type ExecutionMaterial = { taskId: string; kind: MaterialKind; text: string };
export type ModelGrant = { taskId: string; profileId: string; materialKinds: readonly MaterialKind[] };
export type InferenceReceipt = { json: unknown; units: number | null; requestId?: string; reportedModel?: string;
  usage?: { inputTokens: number; outputTokens: number } };

export function prepareModelInput(taskId: string, profileId: string, materials: readonly ExecutionMaterial[], grants: readonly ModelGrant[]) {
  const permitted = new Set<MaterialKind>(['public']);
  for (const grant of grants) {
    if (grant.taskId === taskId && grant.profileId === profileId) grant.materialKinds.forEach(kind => permitted.add(kind));
  }
  return materials.filter(item => item.taskId === taskId && permitted.has(item.kind))
    .map(item => ({ kind: item.kind, text: item.text }));
}

export interface BudgetLedger {
  reserve(id: string, requestId: string, units: number): void;
  settle(id: string, requestId: string, actualUnits: number | null): void;
}

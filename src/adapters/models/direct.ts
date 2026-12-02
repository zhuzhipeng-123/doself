import { DomainError } from '../../contracts/index.js';
import { prepareModelInput } from '../../contracts/execution.js';
import type { BudgetLedger, ExecutionMaterial, InferenceReceipt, ModelGrant, ModelProfile } from '../../contracts/execution.js';

type ModelInput = { kind: string; text: string };
type Transport = (profile: ModelProfile, data: readonly ModelInput[]) => Promise<InferenceReceipt>;

export async function inferDirect(input: {
  profile: ModelProfile;
  budgetId: string;
  requestId: string;
  taskId: string;
  materials: readonly ExecutionMaterial[];
  grants: readonly ModelGrant[];
  beforeSend?: () => void;
}, ledger: BudgetLedger, transport: Transport) {
  const { profile, budgetId, requestId, materials } = input;
  if (!profile.verified || profile.transport !== 'direct') throw new DomainError('INCOMPATIBLE', 'Unverified direct model');
  if (profile.guaranteedMaxUnits === undefined) throw new DomainError('BUDGET_EXCEEDED', 'Provider maximum cost is not verified');
  ledger.reserve(budgetId, requestId, profile.guaranteedMaxUnits);
  let started = false;
  let result;
  try {
    const allowed = prepareModelInput(input.taskId, profile.id, materials, input.grants);
    input.beforeSend?.();
    started = true;
    result = await transport(profile, allowed);
  } catch (error) {
    ledger.settle(budgetId, requestId, started ? null : 0);
    throw error;
  }
  ledger.settle(budgetId, requestId, result.units);
  if (result.units !== null && result.units > profile.guaranteedMaxUnits) {
    throw new DomainError('BUDGET_EXCEEDED', 'Provider reported spending above its recorded ceiling');
  }
  return result;
}

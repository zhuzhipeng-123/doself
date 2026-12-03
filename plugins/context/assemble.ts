import { createHash } from 'node:crypto';
import { DomainError } from '../../src/contracts/index.js';
import type { ContextAssemblyInput, ContextModule, ContextModuleRef, ContextOmission, ContextSnapshot } from '../../src/contracts/context.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const reference = ({ id, revision }: ContextModule) => ({ id, revision });

export const contextSnapshotDigest = (snapshot: ContextSnapshot) => digest(JSON.stringify(snapshot));

export function assembleContext(input: ContextAssemblyInput) {
  const { modules, mandatory, tokenBudget } = input;
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 0) throw new DomainError('INVALID_INPUT', '无效的 Context 预算');
  const byId = new Map(modules.map(module => [module.id, module]));
  const required = new Set(mandatory);
  if (byId.size !== modules.length) throw new DomainError('INVALID_INPUT', 'Context 模块 ID 重复');
  if (mandatory.some(id => !byId.has(id))) throw new DomainError('MISSING_DEP', '缺少必选 Context 模块');

  const selected: ContextSnapshot['selected'] = [];
  const omitted: ContextOmission[] = [];
  const seen = new Map<string, ContextModuleRef>();
  let body = '';
  let tokens = 0;
  const inPriorityOrder = [...modules.filter(module => required.has(module.id)), ...modules.filter(module => !required.has(module.id))];
  for (const module of inPriorityOrder) {
    const ref = reference(module);
    if (module.scope.kind === 'global' ? !input.readGlobal : module.scope.taskId !== input.taskId) {
      if (required.has(module.id)) throw new DomainError('DENIED', '必选 Context 模块超出授权范围');
      omitted.push({ ...ref, reason: 'scope' });
      continue;
    }
    const content = module.body.trim();
    const hash = digest(content);
    const equivalent = seen.get(hash);
    if (equivalent) {
      omitted.push({ ...ref, reason: 'duplicate', equivalent });
      continue;
    }
    const candidate = body ? `${body}\n\n${content}` : content;
    const size = input.countTokens(candidate);
    if (!Number.isSafeInteger(size) || size < 0) throw new DomainError('INVALID_INPUT', 'Context 计数结果无效');
    if (size > tokenBudget) {
      if (required.has(module.id)) throw new DomainError('BUDGET_EXCEEDED', '必选 Context 超出预算');
      omitted.push({ ...ref, reason: 'budget' });
      continue;
    }
    selected.push({ ...ref, source: module.source, hash });
    seen.set(hash, ref);
    body = candidate;
    tokens = size;
  }
  const snapshot: ContextSnapshot = { version: 1, taskId: input.taskId, tokenBudget, tokens, selected, omitted,
    contentHash: digest(body), transport: 'unknown' };
  return { body, snapshot, digest: contextSnapshotDigest(snapshot) };
}

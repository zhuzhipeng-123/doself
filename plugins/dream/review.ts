import { createHash } from 'node:crypto';
import { DomainError } from '../../src/contracts/index.js';
import type { DreamModelOutput, DreamPort, DreamProposal, DreamSettings } from '../../src/contracts/dream.js';
import type { MemoryAccess, MemoryReviewPort, MemoryRevision } from '../../src/contracts/memory.js';

type DreamStore = { transaction<T>(work: () => T): T; get(id: string): DreamProposal | undefined;
  list(taskId: string, pendingOnly?: boolean): DreamProposal[]; add(value: DreamProposal): void;
  update(expected: DreamProposal['state'], value: DreamProposal): void };

const comparisonKey = (entry: MemoryRevision) => JSON.stringify([entry.kind, entry.body.normalize('NFKC').trim().replace(/\s+/g, ' ')]);

export function createDreamReview(store: DreamStore, memory: MemoryReviewPort, scope: MemoryAccess,
                                  now: () => string) {
  function entries(settings: DreamSettings, at: number) {
    const cutoff = at - settings.days * 86_400_000;
    return memory.search(scope).filter(item => Date.parse(item.at) >= cutoff && Date.parse(item.at) <= at)
      .sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id)).slice(0, settings.limit);
  }

  const key = (entry: MemoryRevision) => `${entry.id}:${entry.revision}`;
  const pendingKeys = () => new Set(store.list(scope.taskId, true).map(item => `${item.memoryId}:${item.baseRevision}`));
  function draft(runId: string, entry: MemoryRevision, change: Pick<DreamProposal, 'after' | 'replacement' | 'source' |
    'risk' | 'rationale' | 'sources' | 'retainedMemoryId'>): DreamProposal {
    return { id: createHash('sha256').update(`${runId}:${key(entry)}`).digest('hex').slice(0, 32), runId,
      taskId: scope.taskId, memoryId: entry.id, baseRevision: entry.revision, before: entry.body,
      ...change, state: 'pending', createdAt: now() };
  }

  function plan(runId: string, records: MemoryRevision[]) {
    const pending = pendingKeys();
    const accepted = new Map<string, MemoryRevision>();
    const drafts: DreamProposal[] = [];
    for (const entry of records.toSorted((a, b) => b.sources.length - a.sources.length || a.id.localeCompare(b.id))) {
      const fingerprint = comparisonKey(entry);
      const retained = accepted.get(fingerprint);
      const duplicate = retained && entry.sources.every(source => retained.sources.includes(source));
      if (!retained) accepted.set(fingerprint, entry);
      if (!duplicate && entry.kind !== 'inference' && entry.kind !== 'hypothesis') continue;
      if (pending.has(key(entry))) continue;
      drafts.push(draft(runId, entry, { after: 'disabled', source: 'local', risk: duplicate ? 'low' : 'review',
        rationale: duplicate ? '同作用域已有同一内容，保留条目覆盖全部来源' : '这条推断或假设仍需人工核对',
        sources: entry.sources, ...(duplicate && { retainedMemoryId: retained.id }) }));
    }
    return drafts;
  }

  function planFromModel(runId: string, selected: ReadonlyMap<string, MemoryRevision>, output: DreamModelOutput) {
    const pending = pendingKeys();
    const eligible = (item: MemoryRevision) => item.scope.kind === 'global' ? scope.readGlobal && scope.taskId === ''
      : item.scope.taskId === scope.taskId;
    const drafts: DreamProposal[] = [];
    for (const suggestion of output.suggestions) {
      const target = selected.get(suggestion.target);
      const aliases = [...new Set(suggestion.cited)];
      const cited = aliases.flatMap(id => { const item = selected.get(id); return item && eligible(item) ? [item] : []; });
      if (!target || !eligible(target) || cited.length !== aliases.length || !aliases.includes(suggestion.target) || pending.has(key(target)) ||
          (suggestion.action === 'correct' && (cited.length < 2 || suggestion.replacement === target.body))) continue;
      pending.add(key(target));
      drafts.push(draft(runId, target, { after: suggestion.action === 'correct' ? 'corrected' : 'disabled',
        replacement: suggestion.action === 'correct' ? suggestion.replacement : undefined, source: 'model', risk: 'review',
        rationale: suggestion.reason, sources: [...new Set(cited.flatMap(item => item.sources))].slice(0, 40) }));
    }
    return drafts;
  }

  const decide: DreamPort['decide'] = input => {
    const draft = store.get(input.id);
    if (!draft || draft.taskId !== scope.taskId) throw new DomainError('NOT_FOUND', '整理候选不存在');
    const expected = input.action === 'undo' ? 'applied' : 'pending';
    if (draft.state !== expected) throw new DomainError('CONFLICT', '整理候选状态已变化');
    const result: DreamProposal = { ...draft, actor: scope.principal, decisionAt: now(), explanation: input.explanation,
      state: input.action === 'approve' ? 'applied' : input.action === 'undo' ? 'reverted' : 'rejected' };
    if (input.action === 'reject') store.transaction(() => store.update(expected, result));
    else if (input.action === 'undo' && draft.appliedRevision) {
      memory.restore(scope, draft.memoryId, draft.appliedRevision, draft.baseRevision, () => store.update(expected, result));
    } else if (input.action === 'approve') {
      const record = (changed: MemoryRevision) => {
        if (draft.retainedMemoryId) {
          const retained = memory.read(scope, draft.retainedMemoryId);
          if (retained.status !== 'active' || comparisonKey(retained) !== comparisonKey(changed) ||
            !changed.sources.every(source => retained.sources.includes(source))) {
            throw new DomainError('CONFLICT', '用于合并的另一条记忆已变化');
          }
        }
        result.appliedRevision = changed.revision;
        store.update(expected, result);
      };
      if (draft.after === 'corrected' && draft.replacement) {
        memory.correct(scope, draft.memoryId, draft.baseRevision, { kind: 'inference', body: draft.replacement, sources: draft.sources }, record);
      } else memory.setStatus(scope, draft.memoryId, draft.baseRevision, 'disabled', record);
    } else throw new DomainError('CONFLICT', '找不到可撤销的记忆修订');
    return result;
  };
  return { entries, plan, planFromModel, decide, list: () => store.list(scope.taskId), record: (drafts: DreamProposal[]) => drafts.forEach(store.add) };
}

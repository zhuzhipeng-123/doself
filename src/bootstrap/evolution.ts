import { randomUUID } from 'node:crypto';
import { sqliteEvolution } from '../adapters/storage/evolution.js';
import type { SqliteControlStore } from '../adapters/storage/control.js';
import { automationBindingSchema, automationItemsSchema, automationSettingKey } from '../contracts/automation.js';
import { DomainError, parse } from '../contracts/index.js';
import { runFeedbackInputSchema } from '../contracts/evolution.js';
import type { Run } from '../contracts/control.js';
import { localPrincipal } from '../contracts/reading.js';
import type { StudioAutomationPort } from '../contracts/studio.js';
import type { Control } from '../control/index.js';
import { automationDigest } from '../../plugins/studio/isolated-automation.js';
import type { isolatedAutomation } from '../../plugins/studio/isolated-automation.js';
import { createEvolutionService } from '../../plugins/evolution/service.js';

export function composeEvolution(store: SqliteControlStore, control: Control,
                                 studio: Pick<StudioAutomationPort, 'inspect'>,
                                 isolated: ReturnType<typeof isolatedAutomation> | undefined, at: () => string) {
  function baseline(taskId: string, revision: number) {
    return parse(automationBindingSchema, control.taskRevision(taskId, revision).settings?.[automationSettingKey]);
  }
  const evidenceStore = sqliteEvolution(store.db, work => store.transaction(work));
  function source(run: Run) {
    if (run.principal !== localPrincipal || (run.state !== 'succeeded' && run.state !== 'failed')) return undefined;
    const terminal = control.events(run.id).findLast(event => event.data.state === run.state);
    if (!terminal) return undefined;
    const feedback = evidenceStore.feedback(run.id);
    return { taskId: run.taskId, runId: run.id, evidenceRef: terminal.eventId, outcome: run.state,
      ...(feedback && { feedback: { id: feedback.id, kind: feedback.kind } }) };
  }
  const evolution = createEvolutionService(evidenceStore, {
    candidate(id) {
      const change = studio.inspect(id);
      if (!change) return undefined;
      return { ...change, baselineImplementationDigest: change.baseRevision
        ? baseline(change.taskId, change.baseRevision).candidateHash : automationDigest(null) };
    },
    inventory() {
      return store.tasks().map(({ id: taskId, revision, enabled }) => {
        const spec = control.taskRevision(taskId, revision);
        return { taskId, revision, enabled, title: spec.title, capabilityIds: [...new Set(spec.steps.map(step => step.capability))] };
      });
    },
    sources(rule) {
      if (rule.sourceRunIds.length) return rule.sourceRunIds.flatMap(id => {
        const run = store.run(id);
        const evidence = run?.taskId === rule.taskId && source(run);
        return evidence ? [evidence] : [];
      });
      const selected: NonNullable<ReturnType<typeof source>>[] = [];
      for (const run of store.runs(rule.taskId)) {
        const evidence = source(run);
        if (evidence && (evidence.outcome === 'failed' || evidence.feedback?.kind === 'negative' ||
          evidence.feedback?.kind === 'correction')) selected.push(evidence);
        if (selected.length === 100) break;
      }
      return selected;
    },
    async execute(id, request) {
      const change = studio.inspect(id);
      if (!isolated || !change || request.taskId !== change.taskId || request.revision !== change.baseRevision) {
        throw new DomainError('DENIED', '独立评测无法取得冻结的隔离候选');
      }
      const binding = request.side === 'baseline' ? baseline(change.taskId, change.baseRevision) : change.binding;
      const implementationDigest = request.side === 'baseline' ? binding.candidateHash : change.digest;
      if (implementationDigest !== request.implementationDigest) throw new DomainError('CONFLICT', '隔离评测的实现摘要不匹配');
      const items = parse(automationItemsSchema, request.input);
      const result = await isolated.execute({ ...binding, plan: { ...binding.plan, items } });
      return { value: result.items, evidenceRef: result.ref, implementationDigest, usageTokens: 0, cost: null };
    },
  });
  return { ...evolution,
    feedback: evidenceStore.feedback,
    saveFeedback(run: Run, input: unknown) {
      const request = parse(runFeedbackInputSchema, input);
      return evidenceStore.transaction(() => {
        const evidence = source(run);
        if (!evidence) throw new DomainError('DENIED', '请在本机运行结束后提交反馈');
        const prior = evidenceStore.feedback(run.id, request.requestId);
        if (prior) {
          if (prior.kind !== request.kind || prior.note !== request.note) {
            throw new DomainError('CONFLICT', '反馈请求编号已用于另一份反馈');
          }
          return prior;
        }
        const record = { ...request, id: randomUUID(), runId: run.id, taskId: run.taskId, revision: run.revision,
          evidenceRef: evidence.evidenceRef, at: at() };
        evidenceStore.saveFeedback(record);
        return record;
      });
    },
  };
}

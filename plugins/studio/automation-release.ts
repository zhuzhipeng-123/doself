import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DomainError, parse } from '../../src/contracts/index.js';
import { automationBindingSchema, automationPlanSchema, automationSettingKey } from '../../src/contracts/automation.js';
import type { Task, TaskSpec } from '../../src/contracts/control.js';
import { studioDecisionSchema } from '../../src/contracts/studio.js';
import type { StudioAutomationCandidate, StudioAutomationPort, StudioEvaluation, StudioPort, StudioRelease,
  StudioReleaseStore, StudioTarget } from '../../src/contracts/studio.js';
import { automationDigest } from './isolated-automation.js';
import type { isolatedAutomation } from './isolated-automation.js';

type Tasks = {
  current(id: string): Task | undefined;
  taskRevision(id: string, revision: number): TaskSpec;
  createTask(id: string, spec: TaskSpec, record: (task: Readonly<Task>) => void): Task;
  changeTask(id: string, revision: number, spec: TaskSpec, record: (task: Readonly<Task>) => void, options?: { enabled: boolean }): Task;
};
type Payload = Pick<StudioAutomationCandidate, 'sessionId' | 'taskId' | 'baseRevision' | 'baseline' | 'proposed' | 'binding' | 'isolation'>;
const decisionSchema = studioDecisionSchema.extend({ expectedRevision: z.number().int().nonnegative() });

function candidateDigest({ sessionId, taskId, baseRevision, baseline, proposed, binding, isolation }: Payload) {
  return automationDigest({ sessionId, taskId, baseRevision, baseline, proposed, binding, isolation });
}

function evaluationReference(candidate: string, { fixture, fixtureDigest, implementationDigest, lockDigest, passed, cases }:
                             Omit<StudioEvaluation, 'ref'>) {
  return automationDigest({ candidate, fixture, fixtureDigest, implementationDigest, lockDigest, passed, cases });
}

export function automationReleases(store: StudioReleaseStore<StudioAutomationCandidate>, sessions: StudioPort, tasks: Tasks,
                                   options: { isolated?: ReturnType<typeof isolatedAutomation>; lockDigest: string;
                                     now: () => string; principal: string; newTaskAvailable: (id: string) => boolean;
                                     evolution?: { assertReady(id: string): void; recordApproval(id: string): unknown } }): StudioAutomationPort {
  function target(sessionId: string) {
    const selected = sessions.session(sessionId).target;
    if (selected.kind !== 'automation' || !selected.timezone) throw new DomainError('DENIED', '该工坊会话未绑定自动化任务');
    return selected;
  }

  function current(selected: StudioTarget) {
    const task = tasks.current(selected.taskId);
    if (selected.baseRevision === 0) {
      if (!options.newTaskAvailable(selected.taskId)) throw new DomainError('CONFLICT', '任务已存在，需重新选择活动版本');
      return undefined;
    }
    if (task?.revision !== selected.baseRevision) throw new DomainError('CONFLICT', '任务版本已变化，请重新选择目标');
    const spec = tasks.taskRevision(task.id, task.revision);
    const binding = parse(automationBindingSchema, spec.settings?.[automationSettingKey]);
    return { spec, binding };
  }

  function withStatus(candidate: StudioAutomationCandidate) {
    return { ...candidate, releases: store.decisions(candidate.id), activeRevision: tasks.current(candidate.taskId)?.revision ?? 0 };
  }

  function decide(operation: StudioRelease['operation'], id: string, input: unknown) {
    const decision = parse(decisionSchema, input);
    const candidate = store.candidate(id);
    if (candidate?.kind !== 'automation') throw new DomainError('NOT_FOUND', '自动化候选不存在');
    const selected = target(candidate.sessionId);
    if (candidate.digest !== candidateDigest(candidate) || candidate.digest !== decision.candidateDigest ||
        candidate.evaluation.ref !== decision.evidenceRef ||
        candidate.evaluation.ref !== evaluationReference(candidate.digest, candidate.evaluation)) {
      throw new DomainError('CONFLICT', '候选或评测证据已变化');
    }
    const decisions = store.decisions(id);
    const previous = decisions.find(item => item.operation === operation);
    if (previous) {
      if (decision.expectedRevision !== previous.fromRevision) throw new DomainError('CONFLICT', '审批版本不匹配');
      return previous;
    }
    let release: StudioRelease | undefined;
    const record = (task: Readonly<Task>) => {
      release = { operation, candidateId: id, taskId: task.id, fromRevision: decision.expectedRevision, revision: task.revision,
        candidateDigest: candidate.digest, evidenceRef: candidate.evaluation.ref, actor: options.principal, at: options.now() };
      store.saveDecision(release);
      if (operation === 'approve') options.evolution?.recordApproval(id);
    };
    if (operation === 'approve') {
      if (decision.expectedRevision !== selected.baseRevision) throw new DomainError('CONFLICT', '候选基线已变化');
      const before = current(selected);
      if (!candidate.evaluation.passed || candidate.evaluation.lockDigest !== options.lockDigest ||
          !options.isolated?.compatible(candidate.binding)) {
        throw new DomainError('CONFLICT', '候选需要重新通过隔离评测');
      }
      options.evolution?.assertReady(id);
      const spec: TaskSpec = { title: selected.title, timezone: selected.timezone!, kind: 'automation', modelBudget: 0,
        steps: candidate.proposed.steps.map((step, index) => ({ id: `step-${index + 1}`, kind: 'deterministic', capability: step.capability })),
        settings: { ...before?.spec.settings, [automationSettingKey]: candidate.binding } };
      if (!before) tasks.createTask(selected.taskId, spec, record);
      else tasks.changeTask(selected.taskId, selected.baseRevision, spec, record,
        before.binding.withdrawn && { enabled: true });
    } else {
      const published = decisions.find(item => item.operation === 'approve');
      if (!published || decision.expectedRevision !== published.revision) throw new DomainError('CONFLICT', '只能回退当前候选发布的修订');
      const previousRevision = candidate.baseRevision || published.revision;
      const spec = tasks.taskRevision(candidate.taskId, previousRevision);
      const binding = parse(automationBindingSchema, spec.settings?.[automationSettingKey]);
      const withdraw = !candidate.baseRevision || binding.withdrawn;
      const restored = withdraw ? { ...spec, settings: { ...spec.settings, [automationSettingKey]: { ...binding, withdrawn: true } } } : spec;
      tasks.changeTask(candidate.taskId, decision.expectedRevision, restored, record, withdraw ? { enabled: false } : undefined);
    }
    return release!;
  }

  return {
    has: id => store.candidate(id)?.kind === 'automation',
    inspect(id) {
      const candidate = store.candidate(id);
      return candidate && withStatus(candidate);
    },
    plan(sessionId) {
      const selected = target(sessionId);
      if (!selected.baseRevision) return null;
      const spec = tasks.taskRevision(selected.taskId, selected.baseRevision);
      return parse(automationBindingSchema, spec.settings?.[automationSettingKey]).plan;
    },
    list(sessionId) {
      target(sessionId);
      return store.candidates(sessionId).map(withStatus);
    },
    async prepare(sessionId, input, record, beforeSave) {
      const selected = target(sessionId);
      const before = current(selected);
      const proposed = parse(automationPlanSchema, input);
      if (!options.isolated) throw new DomainError('DENIED', '工坊自动化需要已验证的 Windows 隔离环境');
      const baseline = before?.binding.plan ?? null;
      if (!before?.binding.withdrawn && automationDigest(baseline) === automationDigest(proposed)) {
        throw new DomainError('INVALID_INPUT', '候选设置与当前版本相同');
      }
      const assessed = await options.isolated.prepare(proposed, baseline);
      beforeSave?.();
      return store.transaction(() => {
        current(selected);
        const payload = { sessionId, taskId: selected.taskId, baseRevision: selected.baseRevision, baseline,
          proposed: assessed.binding.plan, binding: assessed.binding, isolation: assessed.isolation };
        const digest = candidateDigest(payload);
        const report = { fixture: 'json-list-v1', fixtureDigest: assessed.isolation.fixtureRef,
          implementationDigest: assessed.binding.candidateHash, lockDigest: options.lockDigest,
          passed: assessed.cases.every(item => item.passed), cases: assessed.cases };
        const candidate: StudioAutomationCandidate = { ...payload, id: randomUUID(), kind: 'automation', createdAt: options.now(), digest,
          evaluation: { ...report, ref: evaluationReference(digest, report) } };
        store.saveCandidate(candidate);
        record?.(candidate);
        return withStatus(candidate);
      });
    },
    approve: (id, input) => decide('approve', id, input),
    rollback: (id, input) => decide('rollback', id, input),
  };
}

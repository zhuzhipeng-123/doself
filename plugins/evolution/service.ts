import { isDeepStrictEqual } from 'node:util';
import { newsEditorTaskId, newsTaskId } from '../../src/contracts/briefing.js';
import { evolutionPlanActivationSchema, evolutionRuleSchema } from '../../src/contracts/evolution.js';
import type { EvolutionCandidate, EvolutionEvidenceView, EvolutionHost, EvolutionPlanSummary, EvolutionRule, EvolutionRuleRevision, EvolutionService,
  EvolutionStore, EvolutionStoredPlan } from '../../src/contracts/evolution.js';
import { DomainError, idSchema, parse } from '../../src/contracts/index.js';
import { assertEvolutionReady, evaluateEvolution, freezeEvolution, linkApprovedStudioCandidate } from './index.js';

export function createEvolutionService(store: EvolutionStore, host: EvolutionHost): EvolutionService {
  const inFlight = new Map<string, Promise<EvolutionEvidenceView | undefined>>();

  function candidate(id: string) {
    const change = host.candidate(parse(idSchema, id));
    if (!change || change.id !== id) throw new DomainError('NOT_FOUND', '工坊候选不存在');
    return change;
  }

  function inventory(rule: EvolutionRuleRevision) {
    return () => host.inventory().map(({ taskId, revision, capabilityIds, enabled }) => ({ taskId, revision, capabilityIds,
      evolutionEnabled: enabled && taskId === rule.rule.taskId && rule.rule.enabled }));
  }

  function summary(title: string, { revision, rule }: EvolutionRuleRevision): EvolutionPlanSummary {
    return { taskId: rule.taskId, title, revision, enabled: rule.enabled };
  }

  function saveRule(rule: EvolutionRule, existing?: EvolutionRuleRevision): EvolutionRuleRevision {
    if (existing && isDeepStrictEqual(existing.rule, rule)) return existing;
    const entry = { revision: (existing?.revision ?? 0) + 1, rule };
    store.saveRule(entry);
    return entry;
  }

  function currentRule(change: EvolutionCandidate, stored?: EvolutionStoredPlan) {
    const rule = store.rule(change.taskId);
    if (stored && stored.ruleRevision !== rule?.revision) throw new DomainError('CONFLICT', '独立评测规则已变化');
    return rule;
  }

  function checkCandidate(change: EvolutionCandidate, rule: EvolutionRuleRevision, stored?: EvolutionStoredPlan) {
    const task = host.inventory().find(task => task.taskId === change.taskId);
    if (!rule.rule.enabled || !task?.enabled) throw new DomainError('DENIED', '任务已停用或关闭进化');
    if (!change.evaluation.passed) throw new DomainError('DENIED', '工坊候选评测未通过');
    if (stored && (stored.plan.target.taskId !== change.taskId || stored.plan.baseline.revision !== change.baseRevision ||
      stored.plan.baseline.implementationDigest !== change.baselineImplementationDigest ||
      stored.plan.candidate.id !== change.id || stored.plan.candidate.implementationDigest !== change.digest ||
      stored.plan.candidate.studioEvidenceRef !== change.evaluation.ref)) {
      throw new DomainError('CONFLICT', '工坊候选与冻结评测不符');
    }
    return task;
  }

  function evidence(id: string): EvolutionEvidenceView | undefined {
    const frozen = store.plan(parse(idSchema, id));
    if (!frozen) return undefined;
    const { ruleRevision, plan } = frozen;
    const report = store.report(id);
    const approval = store.approval(id);
    return { candidateId: id, taskId: plan.target.taskId, baseRevision: plan.baseline.revision, ruleRevision,
      planDigest: plan.digest, datasetDigest: plan.datasetDigest, hypothesis: plan.hypothesis, sources: plan.sources,
      ...(report && { report }), ...(approval && { approval }) };
  }

  async function evaluateCandidate(id: string) {
    const frozen = store.transaction(() => {
      const change = candidate(id);
      const stored = store.plan(id);
      const rule = currentRule(change, stored);
      if (!rule || (!stored && !rule.rule.enabled)) return undefined;
      const task = checkCandidate(change, rule, stored);
      if (task.revision !== change.baseRevision || change.activeRevision !== change.baseRevision) {
        throw new DomainError('CONFLICT', '工坊候选基线已变化');
      }
      if (stored) return { stored, rule };

      const sources = host.sources(rule.rule);
      const configured = new Set(rule.rule.sourceRunIds);
      const distinct = new Set(sources.map(source => source.runId));
      if (distinct.size !== sources.length || (configured.size && distinct.size !== configured.size) ||
        sources.some(source => source.taskId !== change.taskId || (configured.size > 0 && !configured.has(source.runId)))) {
        throw new DomainError('MISSING_DEP', '受信运行证据与规则登记不符');
      }
      if (!sources.length) throw new DomainError('MISSING_DEP', '该任务尚无可用于进化的失败运行或负向反馈');
      const plan = freezeEvolution({ target: { kind: 'task', taskId: change.taskId }, hypothesis: rule.rule.hypothesis,
        sources, dataset: rule.rule.dataset,
        baseline: { revision: change.baseRevision, implementationDigest: change.baselineImplementationDigest },
        candidate: { id: change.id, implementationDigest: change.digest, studioEvidenceRef: change.evaluation.ref } }, inventory(rule));
      if (!plan) throw new DomainError('DENIED', '任务已关闭进化');
      const entry = { ruleRevision: rule.revision, plan };
      store.savePlan(entry);
      return { stored: entry, rule };
    });
    if (!frozen) return undefined;
    if (store.report(id)) return evidence(id);

    const { stored, rule } = frozen;
    const report = await evaluateEvolution(stored.plan, inventory(rule), request => host.execute(id, request));
    return store.transaction(() => {
      const change = candidate(id);
      const sameRule = currentRule(change, stored)!;
      const task = checkCandidate(change, sameRule, stored);
      if (task.revision !== change.baseRevision || change.activeRevision !== change.baseRevision) {
        throw new DomainError('CONFLICT', '工坊候选基线已变化');
      }
      if (!store.report(id)) store.saveReport(id, report);
      return evidence(id);
    });
  }

  function releaseGuard(id: string) {
    const change = candidate(id);
    const stored = store.plan(id);
    const rule = currentRule(change, stored);
    if (!rule || (!stored && !rule.rule.enabled)) return undefined;
    checkCandidate(change, rule, stored);
    const report = store.report(id);
    if (!stored || !report) throw new DomainError('MISSING_DEP', '工坊候选缺少独立进化评测');
    return { change, report, plan: stored.plan, inventory: inventory(rule) };
  }

  return {
    registerRule(input, options) {
      const rule = parse(evolutionRuleSchema, input);
      if (rule.taskId === newsTaskId || rule.taskId === newsEditorTaskId || rule.taskId.startsWith('rss-')) {
        throw new DomainError('DENIED', '进化变更涉及已停用的业务');
      }
      return store.transaction(() => {
        if (!host.inventory().some(task => task.taskId === rule.taskId)) throw new DomainError('NOT_FOUND', '进化目标不在任务目录中');
        const existing = store.rule(rule.taskId);
        return saveRule(options?.preserveActivation && existing ? { ...rule, enabled: existing.rule.enabled } : rule, existing);
      });
    },
    listPlans() {
      return host.inventory().flatMap(({ taskId, title }) => {
        const entry = store.rule(taskId);
        return entry ? [summary(title, entry)] : [];
      });
    },
    setPlanActivation(taskId, input) {
      parse(idSchema, taskId);
      const { revision, enabled } = parse(evolutionPlanActivationSchema, input);
      return store.transaction(() => {
        const task = host.inventory().find(item => item.taskId === taskId);
        const existing = store.rule(taskId);
        if (!task || !existing) throw new DomainError('NOT_FOUND', '该任务暂无已登记的改进计划');
        if (existing.revision !== revision) throw new DomainError('CONFLICT', '改进计划已更新，请重新加载');
        return summary(task.title, saveRule({ ...existing.rule, enabled }, existing));
      });
    },
    prepare(id) {
      const existing = inFlight.get(id);
      if (existing) return existing;
      const pending = evaluateCandidate(id).finally(() => inFlight.delete(id));
      inFlight.set(id, pending);
      return pending;
    },
    assertReady(id) {
      const ready = releaseGuard(id);
      if (ready) assertEvolutionReady(ready.plan, ready.report, ready.inventory);
    },
    recordApproval(id) {
      const ready = releaseGuard(id);
      if (!ready) return undefined;
      const approval = linkApprovedStudioCandidate(ready.plan, ready.report, ready.change, ready.inventory);
      const existing = store.approval(id);
      if (!existing) store.saveApproval(approval);
      else if (!isDeepStrictEqual(existing, approval)) throw new DomainError('CONFLICT', '现有进化审批关联不符');
      return approval;
    },
    state(id) {
      const change = candidate(id);
      const rule = store.rule(change.taskId);
      const stored = store.plan(id);
      const approved = change.releases.some(release => release.operation === 'approve');
      return { required: Boolean(stored || rule?.rule.enabled), stale: Boolean(!approved && stored && stored.ruleRevision !== rule?.revision),
        evidence: evidence(id) ?? null };
    },
    evidence,
  };
}

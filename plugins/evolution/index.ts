import { createHash } from 'node:crypto';
import { newsEditorTaskId, newsTaskId } from '../../src/contracts/briefing.js';
import { DomainError, parse } from '../../src/contracts/index.js';
import { evolutionExecutionSchema, evolutionInputSchema, evolutionInventorySchema, evolutionPlanSchema,
  evolutionReportSchema } from '../../src/contracts/evolution.js';
import type { EvolutionApprovalEvidence, EvolutionExecutor, EvolutionInput, EvolutionInventory, EvolutionPlan,
  EvolutionReport, EvolutionStudioChange } from '../../src/contracts/evolution.js';

const splits = ['replay', 'holdout'] as const;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter(key => record[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hash(value: unknown) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function affected(target: EvolutionInput['target'], inventory: EvolutionInventory) {
  const tasks = parse(evolutionInventorySchema, inventory());
  const byId = new Map(tasks.map(task => [task.taskId, task]));
  if (byId.size !== tasks.length) throw new DomainError('CONFLICT', '任务目录中存在重复标识');
  const anchor = byId.get(target.taskId);
  if (!anchor) throw new DomainError('NOT_FOUND', '进化目标不在任务目录中');
  const ids = target.kind === 'task' ? [target.taskId] :
    tasks.filter(task => task.capabilityIds.includes(target.capabilityId)).map(task => task.taskId).sort();
  if (!ids.includes(target.taskId)) throw new DomainError('INVALID_INPUT', '进化目标未引用该共享能力');
  if (ids.some(id => id === newsTaskId || id === newsEditorTaskId || id.startsWith('rss-'))) {
    throw new DomainError('DENIED', '进化变更涉及已停用的业务');
  }
  return { enabled: anchor.evolutionEnabled, tasks: ids.map(taskId => ({ taskId, revision: byId.get(taskId)!.revision })) };
}

function checkCases(dataset: EvolutionPlan['dataset'], tasks: EvolutionPlan['tasks']) {
  const missing = new Map(tasks.map(task => [task.taskId, new Set<string>(splits)]));
  const seen = new Set<string>();
  const inputSplits = new Map<string, EvolutionPlan['dataset']['cases'][number]['split']>();
  for (const sample of dataset.cases) {
    const groups = missing.get(sample.taskId);
    if (!groups || seen.has(sample.id)) throw new DomainError('INVALID_INPUT', '评测样本任务或样本标识不符');
    const inputKey = hash([sample.taskId, sample.input]);
    const priorSplit = inputSplits.get(inputKey);
    if (priorSplit && priorSplit !== sample.split) throw new DomainError('INVALID_INPUT', '同一任务的回放与留出输入不得重叠');
    groups.delete(sample.split);
    seen.add(sample.id);
    inputSplits.set(inputKey, sample.split);
  }
  if ([...missing.values()].some(groups => groups.size)) {
    throw new DomainError('MISSING_DEP', '每个受影响任务都需要回放和留出样本');
  }
}

export function freezeEvolution(input: unknown, inventory: EvolutionInventory): EvolutionPlan | undefined {
  const request = parse(evolutionInputSchema, input);
  const { enabled, tasks } = affected(request.target, inventory);
  if (!enabled) return undefined;
  if (!tasks.some(task => task.taskId === request.target.taskId && task.revision === request.baseline.revision)) {
    throw new DomainError('CONFLICT', '进化基线修订已经变化');
  }
  if (!request.sources.some(source => source.taskId === request.target.taskId &&
    (source.outcome === 'failed' || source.feedback?.kind === 'negative' || source.feedback?.kind === 'correction'))) {
    throw new DomainError('INVALID_INPUT', '进化计划需要目标任务的失败运行、负反馈或纠正记录');
  }
  checkCases(request.dataset, tasks);
  const plan = { ...request, version: 1 as const, tasks, datasetDigest: hash(request.dataset) };
  return { ...plan, digest: hash(plan) };
}

function checkedPlan(input: EvolutionPlan): EvolutionPlan {
  const plan = parse(evolutionPlanSchema, input);
  const { digest, ...body } = plan;
  if (plan.datasetDigest !== hash(plan.dataset) || digest !== hash(body)) {
    throw new DomainError('CONFLICT', '冻结评测计划或数据集已变化');
  }
  checkCases(plan.dataset, plan.tasks);
  return plan;
}

function checkCurrent(plan: EvolutionPlan, inventory: EvolutionInventory, approvedRevision?: number) {
  const current = affected(plan.target, inventory);
  const expected = plan.tasks.map(task => task.taskId === plan.target.taskId && approvedRevision !== undefined ?
    { ...task, revision: approvedRevision } : task);
  if (!current.enabled) throw new DomainError('DENIED', '任务已关闭进化');
  if (hash(current.tasks) !== hash(expected)) throw new DomainError('CONFLICT', '进化基线或共享能力引用任务已变化');
}

function taskResults(plan: EvolutionPlan, cases: EvolutionReport['cases']): EvolutionReport['tasks'] {
  const totals = new Map(plan.tasks.map(({ taskId, revision }) => [taskId, {
    replay: { taskId, revision, split: 'replay' as const, sampleCount: 0, baselineMatches: 0, candidateMatches: 0 },
    holdout: { taskId, revision, split: 'holdout' as const, sampleCount: 0, baselineMatches: 0, candidateMatches: 0 },
  }]));
  if (cases.length !== plan.dataset.cases.length) throw new DomainError('CONFLICT', '独立评测缺少冻结样本');
  for (const [index, sample] of plan.dataset.cases.entries()) {
    const result = cases[index];
    const groups = totals.get(sample.taskId);
    if (!groups || result?.id !== sample.id || result.baseline.implementationDigest !== plan.baseline.implementationDigest ||
      result.candidate.implementationDigest !== plan.candidate.implementationDigest) {
      throw new DomainError('CONFLICT', '独立评测的样本或实现摘要不符');
    }
    const group = groups[sample.split];
    group.sampleCount++;
    group.baselineMatches += Number(result.baseline.matched);
    group.candidateMatches += Number(result.candidate.matched);
  }
  return [...totals.values()].flatMap(task => Object.values(task).map(group => {
    const { candidateMatches, baselineMatches, sampleCount } = group;
    const passed = sampleCount > 0 && candidateMatches * 10_000 >= sampleCount * plan.dataset.minCandidateBps &&
      (baselineMatches - candidateMatches) * 10_000 <= sampleCount * plan.dataset.maxRegressionBps;
    return { ...group, passed };
  }));
}

export async function evaluateEvolution(input: EvolutionPlan, inventory: EvolutionInventory,
                                        execute: EvolutionExecutor): Promise<EvolutionReport> {
  const plan = checkedPlan(input);
  checkCurrent(plan, inventory);
  const revisions = new Map(plan.tasks.map(task => [task.taskId, task.revision]));
  const cases: EvolutionReport['cases'] = [];
  for (const sample of plan.dataset.cases) {
    const run = async (side: 'baseline' | 'candidate') => {
      const implementationDigest = plan[side].implementationDigest;
      const revision = revisions.get(sample.taskId)!;
      const request = { side, implementationDigest, taskId: sample.taskId, revision, input: structuredClone(sample.input) };
      let output: unknown;
      try {
        output = await execute(request);
      } catch (error) {
        throw new DomainError(error instanceof DomainError ? error.code : 'OUTCOME_UNKNOWN', '独立评测执行失败');
      }
      const { value, ...evidence } = parse(evolutionExecutionSchema, output);
      if (evidence.implementationDigest !== implementationDigest) {
        throw new DomainError('CONFLICT', '评测回执未绑定冻结实现');
      }
      return { ...evidence, matched: canonical(value) === canonical(sample.expected) };
    };
    cases.push({ id: sample.id, baseline: await run('baseline'), candidate: await run('candidate') });
  }
  checkCurrent(plan, inventory);
  const tasks = taskResults(plan, cases);
  const report = { planDigest: plan.digest, datasetDigest: plan.datasetDigest, cases, tasks,
    passed: tasks.every(task => task.passed) };
  return { ...report, digest: hash(report) };
}

function requirePassingReport(plan: EvolutionPlan, input: EvolutionReport) {
  const { digest, ...report } = parse(evolutionReportSchema, input);
  if (report.planDigest !== plan.digest || report.datasetDigest !== plan.datasetDigest || digest !== hash(report) ||
    hash(report.tasks) !== hash(taskResults(plan, report.cases))) {
    throw new DomainError('CONFLICT', '独立评测报告与冻结计划不符');
  }
  if (!report.passed || report.tasks.some(task => !task.passed)) {
    throw new DomainError('DENIED', '独立评测未达到通过条件');
  }
}

export function assertEvolutionReady(input: EvolutionPlan, report: EvolutionReport, inventory: EvolutionInventory): void {
  const plan = checkedPlan(input);
  requirePassingReport(plan, report);
  checkCurrent(plan, inventory);
}

export function linkApprovedStudioCandidate(input: EvolutionPlan, report: EvolutionReport, change: EvolutionStudioChange,
                                            inventory: EvolutionInventory): EvolutionApprovalEvidence {
  const plan = checkedPlan(input);
  requirePassingReport(plan, report);
  if (change.id !== plan.candidate.id || change.taskId !== plan.target.taskId || change.baseRevision !== plan.baseline.revision ||
    change.digest !== plan.candidate.implementationDigest || change.evaluation.ref !== plan.candidate.studioEvidenceRef) {
    throw new DomainError('CONFLICT', '工坊候选与冻结进化计划不符');
  }
  const release = change.releases.at(-1);
  if (!change.evaluation.passed || release?.operation !== 'approve' || release.fromRevision !== change.baseRevision ||
    release.revision !== change.baseRevision + 1 || release.revision !== change.activeRevision || release.taskId !== change.taskId ||
    release.candidateId !== change.id || release.candidateDigest !== change.digest || release.evidenceRef !== change.evaluation.ref) {
    throw new DomainError('DENIED', '需要当前活动修订的工坊审批证据');
  }
  checkCurrent(plan, inventory, release.revision);
  return { taskId: change.taskId, revision: release.revision, candidateId: change.id, candidateDigest: change.digest,
    studioEvidenceRef: release.evidenceRef, planDigest: plan.digest, reportDigest: report.digest };
}

import { expect, it, vi } from 'vitest';
import { assertEvolutionReady, evaluateEvolution, freezeEvolution, linkApprovedStudioCandidate } from '../../plugins/evolution/index.js';
import type { EvolutionExecutor, EvolutionInput, EvolutionStudioChange, EvolutionTaskInventory } from '../../src/contracts/evolution.js';

const original = 'a'.repeat(64);
const replacement = 'b'.repeat(64);
const capabilityId = 'score-reading@1';

function fixture() {
  const tasks = [
    { taskId: 'recommendations', revision: 2, evolutionEnabled: false, capabilityIds: [capabilityId] },
    { taskId: 'reading', revision: 4, evolutionEnabled: true, capabilityIds: [capabilityId] },
  ] satisfies EvolutionTaskInventory[];
  const inventory = () => tasks;
  const request: EvolutionInput = {
    target: { kind: 'capability', taskId: 'reading', capabilityId },
    hypothesis: 'Pick high-value articles while preserving the other task’s duplicate filter',
    sources: [{ taskId: 'reading', runId: 'feedback-run', evidenceRef: 'run.failed', outcome: 'failed' }],
    baseline: { revision: 4, implementationDigest: original },
    candidate: { id: 'candidate', implementationDigest: replacement, studioEvidenceRef: 'studio-evaluation' },
    dataset: { minCandidateBps: 10_000, maxRegressionBps: 0, cases: [
      { id: 'r1', taskId: 'reading', split: 'replay', input: { tag: 'previously-missed' }, expected: { keep: true, reason: 'value' } },
      { id: 'r2', taskId: 'reading', split: 'holdout', input: { tag: 'duplicate' }, expected: { keep: false, reason: 'noise' } },
      { id: 's1', taskId: 'recommendations', split: 'replay', input: { tag: 'other-task' }, expected: { keep: true, reason: 'value' } },
      { id: 's2', taskId: 'recommendations', split: 'holdout', input: { tag: 'duplicate' }, expected: { keep: false, reason: 'noise' } },
    ] },
  };
  return { inventory, request, tasks };
}

function evaluator(regress = false): EvolutionExecutor {
  return async ({ taskId, implementationDigest, side, input }) => {
    const candidate = implementationDigest === replacement;
    const tag = (input as { tag: string }).tag;
    const keep = (candidate || tag !== 'previously-missed') && (tag !== 'duplicate' ||
      (candidate && regress && taskId === 'recommendations'));
    return { implementationDigest, evidenceRef: `${side}-${taskId}-${tag}`, value: { reason: keep ? 'value' : 'noise', keep },
      usageTokens: candidate ? null : 0, cost: candidate ? null : { currency: 'USD', micros: 0 } };
  };
}

it('T13-C01 respects task opt-in, links failure evidence, and distinguishes no feedback from a correction', () => {
  const { request, inventory, tasks } = fixture();
  tasks[1]!.evolutionEnabled = false;
  expect(freezeEvolution(request, inventory)).toBeUndefined();
  tasks[1]!.evolutionEnabled = true;
  const source = request.sources[0]!;
  expect(freezeEvolution(request, inventory)?.sources).toEqual([source]);
  source.outcome = 'succeeded';
  expect(() => freezeEvolution(request, inventory)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  source.feedback = { id: 'owner-correction', kind: 'correction' };
  expect(freezeEvolution(request, inventory)?.sources[0]?.feedback).toEqual(source.feedback);
  expect(tasks[1]!.revision).toBe(4);
});

it('T13-C01 keeps the paused briefing and retired RSS tasks out of the evolution path', () => {
  const { request, inventory, tasks } = fixture();
  for (const taskId of ['daily-news', 'daily-news-editor', 'rss-retired']) {
    const unaffected: EvolutionTaskInventory = { taskId, revision: 1, evolutionEnabled: false, capabilityIds: [] };
    tasks.push(unaffected);
    expect(freezeEvolution(request, inventory)?.tasks).toHaveLength(2);
    expect(() => freezeEvolution({ ...request, target: { kind: 'task', taskId } }, inventory))
      .toThrow(expect.objectContaining({ code: 'DENIED' }));
    unaffected.capabilityIds.push(capabilityId);
    expect(() => freezeEvolution(request, inventory)).toThrow(expect.objectContaining({ code: 'DENIED' }));
    tasks.pop();
  }
});

it('T13-C02 runs both frozen versions on identical inputs and blocks a holdout regression on another consumer', async () => {
  const { request, inventory } = fixture();
  const plan = freezeEvolution(request, inventory)!;
  const execute = vi.fn(evaluator(true));
  const report = await evaluateEvolution(plan, inventory, execute);
  expect(execute).toHaveBeenCalledTimes(8);
  for (let i = 0; i < execute.mock.calls.length; i += 2) {
    const baseline = execute.mock.calls[i]![0];
    const candidate = execute.mock.calls[i + 1]![0];
    expect(baseline).toMatchObject({ side: 'baseline', implementationDigest: original });
    expect(candidate).toEqual({ ...baseline, side: 'candidate', implementationDigest: replacement });
    expect(baseline).not.toHaveProperty('expected');
  }
  expect(report.passed).toBe(false);
  expect(report.tasks.filter(task => !task.passed)).toEqual([{ taskId: 'recommendations', revision: 2, split: 'holdout',
    sampleCount: 1, baselineMatches: 1, candidateMatches: 0, passed: false }]);
  expect(report.tasks.find(task => task.taskId === 'reading' && task.split === 'replay'))
    .toMatchObject({ baselineMatches: 0, candidateMatches: 1 });
  expect(report.cases[0]?.candidate).toMatchObject({ evidenceRef: 'candidate-reading-previously-missed', usageTokens: null, cost: null });
  expect(report.cases[0]?.candidate).not.toHaveProperty('value');
  expect(() => assertEvolutionReady(plan, report, inventory)).toThrow(expect.objectContaining({ code: 'DENIED' }));
});

it('T13-C02 requires both splits for every consumer and revalidates the dependency snapshot before release', async () => {
  const { request, tasks, inventory } = fixture();
  const sample = request.dataset.cases.pop()!;
  expect(() => freezeEvolution(request, inventory)).toThrow(expect.objectContaining({ code: 'MISSING_DEP' }));
  request.dataset.cases.push({ ...sample, input: { tag: 'other-task' } });
  expect(() => freezeEvolution(request, inventory)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  request.dataset.cases.pop();
  request.dataset.cases.push(sample);
  const plan = freezeEvolution(request, inventory)!;
  const report = await evaluateEvolution(plan, inventory, evaluator());
  expect(report.passed).toBe(true);
  expect(() => assertEvolutionReady(plan, report, inventory)).not.toThrow();
  tasks.push({ taskId: 'new-consumer', revision: 1, evolutionEnabled: false, capabilityIds: [capabilityId] });
  expect(() => assertEvolutionReady(plan, report, inventory)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  tasks.pop();
  const execute = evaluator();
  await expect(evaluateEvolution(plan, inventory, async input => {
    tasks[0]!.revision = 3;
    return execute(input);
  })).rejects.toMatchObject({ code: 'CONFLICT' });
  tasks[1]!.revision = 5;
  expect(() => freezeEvolution(request, inventory)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
});

it('T13-C02 applies the candidate floor and regression limit separately at inclusive thresholds', async () => {
  const { request, inventory } = fixture();
  request.dataset.cases.push({ id: 's3', taskId: 'recommendations', split: 'holdout',
    input: { tag: 'held-out-article' }, expected: { keep: true, reason: 'value' } });
  const execute = evaluator(true);
  for (const [minCandidateBps, maxRegressionBps, passed] of [
    [5_000, 5_000, true], [5_001, 5_000, false], [5_000, 4_999, false],
  ] as const) {
    const plan = freezeEvolution({ ...request, dataset: { ...request.dataset, minCandidateBps, maxRegressionBps } }, inventory)!;
    expect((await evaluateEvolution(plan, inventory, execute)).passed).toBe(passed);
  }
});

it('T13-C03 detects tampering of the thresholds, frozen failure samples, outcomes and implementation receipts', async () => {
  const { request, inventory } = fixture();
  const plan = freezeEvolution(request, inventory)!;
  const edited = structuredClone(plan);
  edited.dataset.maxRegressionBps = 10_000;
  await expect(evaluateEvolution(edited, inventory, evaluator())).rejects.toMatchObject({ code: 'CONFLICT' });
  edited.dataset.maxRegressionBps = 0;
  edited.dataset.cases.splice(0, 1);
  await expect(evaluateEvolution(edited, inventory, evaluator())).rejects.toMatchObject({ code: 'CONFLICT' });
  const execute = evaluator();
  await expect(evaluateEvolution(plan, inventory, async input => ({ ...await execute(input), implementationDigest: 'c'.repeat(64) })))
    .rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(evaluateEvolution(plan, inventory, async () => { throw new Error('private process output'); }))
    .rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN', sanitizedMessage: '独立评测执行失败' });
  const report = await evaluateEvolution(plan, inventory, async input => {
    const result = await execute(input);
    (input.input as { tag: string }).tag = 'mutated candidate input';
    return result;
  });
  expect(report.passed).toBe(true);
  report.cases[0]!.candidate.matched = false;
  expect(() => assertEvolutionReady(plan, report, inventory)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
});

it('T13-C02 links only the current independently evaluated approval from the Studio change history', async () => {
  const { request, inventory, tasks } = fixture();
  const plan = freezeEvolution(request, inventory)!;
  const report = await evaluateEvolution(plan, inventory, evaluator());
  const change: EvolutionStudioChange = { id: 'candidate', taskId: 'reading', baseRevision: 4, digest: replacement,
    evaluation: { ref: 'studio-evaluation', passed: true }, releases: [], activeRevision: 4 };
  expect(() => linkApprovedStudioCandidate(plan, report, change, inventory)).toThrow(expect.objectContaining({ code: 'DENIED' }));
  change.releases.push({ operation: 'approve', candidateId: 'candidate', taskId: 'reading', fromRevision: 4, revision: 5,
    candidateDigest: replacement, evidenceRef: 'studio-evaluation', actor: 'local', at: '2026-12-02T00:00:00.000Z' });
  change.activeRevision = 5;
  tasks[1]!.revision = 5;
  expect(linkApprovedStudioCandidate(plan, report, change, inventory)).toEqual({ taskId: 'reading', revision: 5, candidateId: 'candidate',
    candidateDigest: replacement, studioEvidenceRef: 'studio-evaluation', planDigest: plan.digest, reportDigest: report.digest });
  tasks[0]!.revision++;
  expect(() => linkApprovedStudioCandidate(plan, report, change, inventory)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  tasks[0]!.revision--;
  change.releases.push({ ...change.releases[0]!, operation: 'rollback', fromRevision: 5, revision: 6 });
  change.activeRevision = 6;
  tasks[1]!.revision = 6;
  expect(() => linkApprovedStudioCandidate(plan, report, change, inventory)).toThrow(expect.objectContaining({ code: 'DENIED' }));
  expect(tasks[1]!.revision).toBe(6);
});

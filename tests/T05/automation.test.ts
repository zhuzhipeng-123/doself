import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { studioModelSchema } from '../../src/adapters/models/openai-chat.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import type { AutomationItems, AutomationPlan, AutomationStep } from '../../src/contracts/automation.js';
import { DomainError } from '../../src/contracts/index.js';
import type { CandidatePhase, CandidateSandbox } from '../../src/contracts/sandbox.js';
import type { StudioAutomationChange } from '../../src/contracts/studio.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const locator = { taskId: 'local-list', title: '处理本机列表', timezone: 'UTC' };
const plan: AutomationPlan = {
  items: [{ title: 'Alpha', selected: true, owner: 'private-local-sentinel' }, { title: 'Beta', selected: false },
    { title: 'Gamma', selected: true }],
  steps: [{ capability: 'json-list.filter@1', field: 'selected', equals: true },
    { capability: 'json-list.project@1', fields: ['title'] }],
};
const decision = ({ activeRevision, evaluation, digest: candidateDigest }: StudioAutomationChange) =>
  ({ expectedRevision: activeRevision, evidenceRef: evaluation.ref, candidateDigest });

function listSandbox() {
  const calls: CandidatePhase[] = [];
  let falsify = false;
  let nextExecutionFails = false;
  function execute(data: AutomationItems, steps: AutomationStep[]) {
    return steps.reduce((rows, step) => {
      switch (step.capability) {
        case 'json-list.filter@1': return rows.filter(row => row[step.field] === step.equals);
        case 'json-list.project@1': return rows.map(row => Object.fromEntries(
          step.fields.flatMap(field => Object.hasOwn(row, field) ? [[field, row[field]!]] : [])));
        case 'json-list.limit@1': return rows.slice(0, step.count);
      }
    }, data);
  }
  const sandbox: CandidateSandbox = { environmentRef: digest('fixture-runtime'),
    async run(phase, source, input) {
      calls.push(phase);
      if (phase === 'execution' && nextExecutionFails) {
        nextExecutionFails = false;
        throw new DomainError('INVALID_INPUT', 'fixture baseline failure');
      }
      const steps = JSON.parse(/^const steps = (.+);$/m.exec(source)![1]!) as AutomationStep[];
      const output = phase === 'development' ? steps : phase === 'evaluation'
        ? falsify ? 'all passed' : (input as AutomationItems[]).map(data => execute(data, steps))
        : execute(input as AutomationItems, steps);
      return { phase, output, candidateHash: digest(source), inputHash: digest(JSON.stringify({ phase, input })),
        evidenceHash: digest(JSON.stringify({ phase, output })), elapsedMs: 1 };
    } };
  return { sandbox, calls, falsify: () => { falsify = true; }, failExecution: () => { nextExecutionFails = true; } };
}

it('T05 keeps drafts unpublished, freezes approvals, reuses shared steps and rolls back on the original entry', async () => {
  const isolated = listSandbox();
  const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture', sandbox: isolated.sandbox });
  try {
    const draft = app.studio.createDraft(locator);
    const competing = app.studio.createDraft(locator);
    expect(app.studio.targets(locator.title)).toEqual([]);
    expect(app.tasks.list().some(item => item.task.id === locator.taskId)).toBe(false);
    expect(() => app.tasks.start(locator.taskId, 'draft')).toThrow(expect.objectContaining({ code: 'DENIED' }));
    expect(() => app.studio.createDraft({ ...locator, taskId: 'reading' })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    const candidate = await app.studioAutomation.prepare(draft.id, plan);
    const duplicate = await app.studioAutomation.prepare(competing.id, plan);
    expect(candidate.evaluation.cases.every(item => item.passed)).toBe(true);
    expect(() => app.studioAutomation.approve(candidate.id, { ...decision(candidate), evidenceRef: 'untrusted' }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(app.studioAutomation.approve(candidate.id, decision(candidate))).toMatchObject({ fromRevision: 0, revision: 1 });
    expect(() => app.studioAutomation.approve(duplicate.id, decision(duplicate)))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(app.studio.targets(locator.title)).toMatchObject([{ taskId: locator.taskId, baseRevision: 1 }]);

    const other = app.studio.createDraft({ ...locator, taskId: 'unrelated-list' });
    const otherPlan = await app.studioAutomation.prepare(other.id, plan);
    app.studioAutomation.approve(otherPlan.id, decision(otherPlan));
    expect(app.studio.targets(locator.title).map(item => item.taskId)).toEqual([locator.taskId, 'unrelated-list']);
    const revision = app.studio.create({ taskId: locator.taskId, baseRevision: 1 });
    expect(() => app.studio.append(revision.id, { taskId: 'unrelated-list', baseRevision: 1, requestId: 'cross', text: 'change' }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    const initial = app.tasks.start(locator.taskId, 'initial').run;
    await app.idle();
    expect(app.evidence(initial.id).events.at(-1)?.data).toMatchObject({ result: [{ title: 'Alpha' }, { title: 'Gamma' }], modelCalls: 0 });
    const next = await app.studioAutomation.prepare(revision.id, { ...plan, steps: [...plan.steps,
      { capability: 'json-list.limit@1', count: 1 }] });
    expect(app.studioAutomation.plan(revision.id)).toEqual(plan);
    const published = app.studioAutomation.approve(next.id, decision(next));
    const after = app.tasks.start(locator.taskId, 'after-publish').run;
    await app.idle();
    expect(app.evidence(after.id).events.at(-1)?.data).toMatchObject({ result: [{ title: 'Alpha' }], modelCalls: 0 });
    expect(app.tasks.list().find(item => item.task.id === 'unrelated-list')?.task.revision).toBe(1);
    expect(app.tasks.list().find(item => item.task.id === 'reading')?.task.revision).toBe(1);
    app.studioAutomation.rollback(next.id, { ...decision(next), expectedRevision: published.revision });
    const restored = app.tasks.start(locator.taskId, 'restored').run;
    await app.idle();
    expect(app.evidence(restored.id).events.at(-1)?.data.result).toEqual(app.evidence(initial.id).events.at(-1)?.data.result);
    app.studioAutomation.rollback(otherPlan.id, { ...decision(otherPlan), expectedRevision: 1 });
    expect(() => app.tasks.setEnabled('unrelated-list', true)).toThrow(expect.objectContaining({ code: 'DENIED' }));
    expect(isolated.calls).toContain('execution');
  } finally { await app.close(); }
});

it('T05 records a failed evaluator report and requires a verified sandbox before approving any task', async () => {
  const isolated = listSandbox();
  isolated.falsify();
  const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture', sandbox: isolated.sandbox });
  const noSandbox = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture' });
  try {
    const draft = app.studio.createDraft(locator);
    await expect(app.studioAutomation.prepare(draft.id, { ...plan, script: 'unknown' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const candidate = await app.studioAutomation.prepare(draft.id, plan);
    expect(candidate.evaluation.passed).toBe(false);
    expect(() => app.studioAutomation.approve(candidate.id, decision(candidate))).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(app.studioAutomation.list(draft.id)[0]?.releases).toEqual([]);
    const direct = noSandbox.studio.createDraft(locator);
    await expect(noSandbox.studioAutomation.prepare(direct.id, plan)).rejects.toMatchObject({ code: 'DENIED' });
  } finally {
    await app.close();
    await noSandbox.close();
  }
});

it('T05 exercises the model proposal stage while keeping saved automation inputs local', async () => {
  const isolated = listSandbox();
  const model = studioModelSchema.parse({ provider: 'fixture', model: 'fixture-model', credentialEnv: 'DOSELF_AUTOMATION_TEST_KEY',
    endpoint: 'https://studio-example.invalid/chat', budgetId: 'automation-test', authorizedTotalUnits: 6000,
    guaranteedMaxUnits: 3000, maxOutputTokens: 100, authorizedToSendStudioRequests: true });
  const infer = vi.fn<typeof fetch>(async (input, options) => {
    expect(input).toBe(model.endpoint);
    expect(String(options?.body)).not.toContain('private-local-sentinel');
    expect(String(options?.body)).not.toContain('private-context-sentinel');
    return Response.json({ id: 'fixture-generation', model: model.model,
      choices: [{ message: { content: JSON.stringify({ steps: [{ capability: 'json-list.limit@1', count: 1 }] }) } }],
      usage: { total_tokens: 40 } });
  });
  vi.stubEnv(model.credentialEnv, 'only-a-local-test-value');
  vi.stubGlobal('fetch', infer);
  const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture', sandbox: isolated.sandbox, studioModel: model });
  try {
    const draft = app.studio.createDraft(locator);
    const candidate = await app.studioAutomation.prepare(draft.id, plan);
    app.studioAutomation.approve(candidate.id, decision(candidate));
    app.context.configure(locator.taskId, { expectedRevision: 0, reason: 'privacy fixture',
      modules: [{ id: 'private-notes', source: 'local', body: 'private-context-sentinel', enabled: true, required: false }] });
    const target = { taskId: locator.taskId, baseRevision: 1 };
    const session = app.studio.create(target);
    app.studio.append(session.id, { ...target, text: '保留现有输入，仅取第一条', requestId: 'msg' });
    const { run } = await app.development.develop(session.id, { ...target, requestId: 'generate' });
    await app.idle();
    const evidence = app.evidence(run.id);
    expect(evidence.run).toMatchObject({ state: 'succeeded', modelCalls: 1 });
    expect(evidence.events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'capabilities.discovered' })]));
    expect(app.context.snapshots(locator.taskId, run.id)[0]).toMatchObject({ revision: 1, snapshot: {
      omitted: [{ id: 'configured:private-notes', reason: 'authorization' }], transport: 'unknown',
    } });
    expect(app.studioAutomation.list(session.id)[0]).toMatchObject({ proposed: { items: plan.items },
      evaluation: { passed: true }, releases: [] });
    expect(infer).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it('T13 holds a real workshop release until the separate evaluation of frozen samples passes after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'doself-evolution-integration-'));
  const fixture = listSandbox();
  const options = { filename: join(directory, 'integration.sqlite'), sandbox: fixture.sandbox, lockDigest: 'fixture',
    onError: (error: unknown) => { if (!(error instanceof DomainError && error.message === 'fixture baseline failure')) throw error; } };
  let app = await createReadingApp(options);
  try {
    const draft = app.studio.createDraft(locator);
    const initial = await app.studioAutomation.prepare(draft.id, plan);
    app.studioAutomation.approve(initial.id, decision(initial));
    fixture.failExecution();
    const source = app.tasks.start(locator.taskId, 'baseline-run').run;
    await app.idle();
    expect(app.evidence(source.id).run.state).toBe('failed');
    const successful = app.tasks.start(locator.taskId, 'successful-but-unhelpful').run;
    await app.idle();
    expect(app.evidence(successful.id).run.state).toBe('succeeded');
    const request = { requestId: 'feedback-1', kind: 'negative' as const, note: 'Local private feedback note' };
    const feedback = app.saveFeedback(successful.id, request);
    expect(app.saveFeedback(successful.id, request)).toEqual(feedback);
    expect(() => app.saveFeedback(successful.id, { ...request, kind: 'positive' }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    const unrelated = app.tasks.start('model-offers', 'unrelated').run;
    await app.idle();
    app.saveFeedback(unrelated.id, { requestId: 'feedback-2', kind: 'negative' });
    const configured = { ...options, evolutionRules: [{ taskId: locator.taskId, enabled: true,
      hypothesis: '仅保留第一条已筛选记录', sourceRunIds: [], dataset: {
        minCandidateBps: 10_000, maxRegressionBps: 0,
        cases: (['replay', 'holdout'] as const).map((split, index) => ({
          id: split, taskId: locator.taskId, split, input: [{ title: `kept-${index}`, selected: true },
            { title: `extra-${index}`, selected: true }], expected: [{ title: `kept-${index}` }],
        })),
      } }] };
    await app.close();
    app = await createReadingApp(configured);
    expect(app.evidence(successful.id).feedback).toEqual(feedback);
    const session = app.studio.create({ taskId: locator.taskId, baseRevision: 1 });
    const wrong = await app.studioAutomation.prepare(session.id, { ...plan, steps: [{ capability: 'json-list.limit@1', count: 1 }] });
    expect(() => app.studioAutomation.approve(wrong.id, decision(wrong))).toThrow(expect.objectContaining({ code: 'MISSING_DEP' }));
    expect(await app.evolution.prepare(wrong.id)).toMatchObject({ report: { passed: false } });
    expect(() => app.studioAutomation.approve(wrong.id, decision(wrong))).toThrow(expect.objectContaining({ code: 'DENIED' }));
    const change = await app.studioAutomation.prepare(session.id, { ...plan, steps: [...plan.steps,
      { capability: 'json-list.limit@1', count: 1 }] });
    const evaluated = await app.evolution.prepare(change.id);
    expect(evaluated).toMatchObject({ report: { passed: true },
      sources: expect.arrayContaining([{ runId: successful.id, outcome: 'succeeded', taskId: locator.taskId,
        evidenceRef: feedback.evidenceRef, feedback: { id: feedback.id, kind: 'negative' } },
      expect.objectContaining({ runId: source.id, outcome: 'failed' })]) });
    expect(evaluated?.sources).toHaveLength(2);
    expect(JSON.stringify(evaluated)).not.toContain(request.note);
    app.saveFeedback(successful.id, { requestId: 'feedback-3', kind: 'positive' });
    expect(await app.evolution.prepare(change.id)).toEqual(evaluated);
    await app.close();
    app = await createReadingApp(configured);
    app.studioAutomation.approve(change.id, decision(change));
    expect(app.evolution.state(change.id).evidence?.approval).toMatchObject({ revision: 2, candidateId: change.id });
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

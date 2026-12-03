import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createEvolutionService } from '../../plugins/evolution/service.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { sqliteEvolution } from '../../src/adapters/storage/evolution.js';
import { createSqliteStudioStore } from '../../src/adapters/storage/studio.js';
import { createSqliteStudioReleaseStore } from '../../src/adapters/storage/studio-release.js';
import { limitItemsCapability } from '../../src/contracts/automation.js';
import type { AutomationPlan } from '../../src/contracts/automation.js';
import type { TaskSpec } from '../../src/contracts/control.js';
import type { EvolutionHost, EvolutionRule } from '../../src/contracts/evolution.js';
import type { StudioAutomationCandidate } from '../../src/contracts/studio.js';
import { Control } from '../../src/control/index.js';

const taskId = 'reading-list';
const id = 'candidate';
const baselineDigest = 'a'.repeat(64);
const candidateDigest = 'b'.repeat(64);
const at = '2026-12-02T00:00:00Z';
const spec: TaskSpec = { title: 'Reading', kind: 'automation', timezone: 'UTC', modelBudget: 0,
  steps: [{ id: 'read', kind: 'deterministic', capability: limitItemsCapability }] };
const plan: AutomationPlan = { items: [], steps: [{ capability: limitItemsCapability, count: 1 }] };
const pass: EvolutionHost['execute'] = async (_id, { implementationDigest, side, input }) => ({
  value: { keep: input === 'replay-input' }, implementationDigest,
  evidenceRef: createHash('sha256').update(JSON.stringify({ side, input })).digest('hex'),
  usageTokens: 0, cost: { currency: 'USD', micros: 0 },
});

function open(file = ':memory:', execute = pass) {
  const database = new SqliteControlStore(file);
  const control = new Control(database);
  const transaction = database.transaction.bind(database);
  const studio = createSqliteStudioStore(database.db, transaction);
  const releases = createSqliteStudioReleaseStore<StudioAutomationCandidate>(database.db, transaction, 'automation');
  const host: EvolutionHost = {
    candidate(candidateId) {
      const change = releases.candidate(candidateId);
      if (!change) return undefined;
      return { ...change, releases: releases.decisions(candidateId), activeRevision: control.task(change.taskId).revision,
        baselineImplementationDigest: baselineDigest };
    },
    inventory: () => database.tasks().map(task => ({ taskId: task.id, revision: task.revision, enabled: task.enabled, title: spec.title,
      capabilityIds: control.taskRevision(task.id, task.revision).steps.map(step => step.capability) })),
    sources: rule => rule.sourceRunIds.flatMap(runId => {
      const run = database.run(runId);
      const event = database.events(runId).at(-1);
      if (!run || !event || (run.state !== 'succeeded' && run.state !== 'failed')) return [];
      return [{ taskId: run.taskId, runId, evidenceRef: event.eventId, outcome: run.state }];
    }),
    execute,
  };
  function seed(): EvolutionRule {
    control.createTask(taskId, spec);
    const run = control.startRun({ taskId, triggerId: 'fixture', principal: 'local', cause: 'test', idempotencyKey: 'failure', hop: 0 }).run;
    control.report(control.claim(run.id, 'fixture').lease, { kind: 'failed', code: 'TRANSIENT', retryable: false });
    studio.save({ id: 'session', target: { taskId, baseRevision: 1, title: spec.title, enabled: true, kind: 'automation', timezone: 'UTC' }, createdAt: at,
      status: 'needs_model_configuration', messages: [] });
    releases.saveCandidate({ id, kind: 'automation', sessionId: 'session', taskId, baseRevision: 1, createdAt: at, digest: candidateDigest,
      baseline: { ...plan, steps: [{ capability: limitItemsCapability, count: 4 }] }, proposed: plan,
      binding: { plan, candidateHash: candidateDigest, environmentRef: candidateDigest },
      isolation: { developmentRef: 'development', evaluationRef: 'isolation-evaluation', fixtureRef: 'fixture' },
      evaluation: { ref: 'studio-evaluation', fixture: 'fixture', fixtureDigest: 'fixture-digest', lockDigest: 'lock',
        implementationDigest: candidateDigest, cases: [], passed: true } });
    return { taskId, enabled: true, hypothesis: 'Keep valuable entries and reject duplicates', sourceRunIds: [run.id],
      dataset: { minCandidateBps: 10_000, maxRegressionBps: 0, cases: [
        { id: 'replay', taskId, split: 'replay', input: 'replay-input', expected: { keep: true } },
        { id: 'holdout', taskId, split: 'holdout', input: 'holdout-input', expected: { keep: false } },
      ] } };
  }
  return { control, database, host, releases, seed, service: createEvolutionService(sqliteEvolution(database.db, transaction), host) };
}

it('T13-C01 upgrades an existing task database and opts in only through the registered local rule', () => {
  const db = new SqliteControlStore(':memory:');
  try {
    const control = new Control(db);
    control.createTask(taskId, spec);
    const before = db.revision(taskId, 1);
    const store = sqliteEvolution(db.db, db.transaction.bind(db));
    expect(store.rule(taskId)).toBeUndefined();
    expect(db.revision(taskId, 1)).toEqual(before);
    expect(db.diagnostics()).toMatchObject({ integrity: 'ok', foreignKeyErrors: 0 });
  } finally {
    db.close();
  }
});

it('T13-C01 accepts only configured rules and real source references, and never evaluates a task without a rule', async () => {
  const execute = vi.fn(pass);
  const { seed, service, database } = open(':memory:', execute);
  try {
    const rule = seed();
    await expect(service.prepare(id)).resolves.toBeUndefined();
    expect(() => service.assertReady(id)).not.toThrow();
    expect(execute).not.toHaveBeenCalled();
    expect(() => service.registerRule({ ...rule, usageTokens: 0 })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => service.registerRule({ ...rule, taskId: 'daily-news' })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    const retired = { ...rule, taskId: 'daily-news', dataset: { ...rule.dataset, cases: rule.dataset.cases
      .map(sample => ({ ...sample, taskId: 'daily-news' })) } };
    expect(() => service.registerRule(retired)).toThrow(expect.objectContaining({ code: 'DENIED' }));
    const enabled = service.registerRule({ ...rule, sourceRunIds: ['missing-run'] });
    expect(service.registerRule({ ...rule, sourceRunIds: ['missing-run'] })).toEqual(enabled);
    expect(() => service.assertReady(id)).toThrow(expect.objectContaining({ code: 'MISSING_DEP' }));
    await expect(service.prepare(id)).rejects.toMatchObject({ code: 'MISSING_DEP' });
    expect(service.evidence(id)).toBeUndefined();
    const changed = service.registerRule(rule);
    expect(changed.revision).toBe(enabled.revision + 1);
    const first = service.prepare(id);
    expect(service.prepare(id)).toBe(first);
    const evidence = await first;
    expect(execute).toHaveBeenCalledTimes(4);
    expect(evidence?.sources[0]).toMatchObject({ runId: rule.sourceRunIds[0], outcome: 'failed' });
    expect(evidence?.report?.passed).toBe(true);
    expect(evidence).not.toHaveProperty('dataset');
    expect(evidence?.report?.cases[0]?.candidate).not.toHaveProperty('value');
    expect(evidence?.report?.cases[0]?.candidate).not.toHaveProperty('expected');
    expect(JSON.stringify(evidence)).not.toMatch(/replay-input|holdout-input/);
    expect(() => service.assertReady(id)).not.toThrow();
  } finally {
    database.close();
  }
});

it('T13-C02 persists failed holdout results and refuses drift or a disabled target even after restart', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'doself-evolution-failed-'));
  const file = join(temp, 'control.sqlite');
  const initial = open(file, async (candidateId, input) => ({ ...await pass(candidateId, input), value: { keep: true } }));
  let restarted: ReturnType<typeof open> | undefined;
  try {
    const rule = initial.seed();
    initial.service.registerRule(rule);
    const original = await initial.service.prepare(id);
    expect(original?.report?.tasks.find(result => result.split === 'holdout')).toMatchObject({ passed: false });
    initial.database.close();
    const execute = vi.fn(pass);
    restarted = open(file, execute);
    const { service, control } = restarted;
    expect(await service.prepare(id)).toEqual(original);
    expect(execute).not.toHaveBeenCalled();
    expect(() => service.assertReady(id)).toThrow(expect.objectContaining({ code: 'DENIED' }));
    control.setEnabled(taskId, false);
    await expect(service.prepare(id)).rejects.toMatchObject({ code: 'DENIED' });
    control.setEnabled(taskId, true);
    control.changeTask(taskId, 1, { ...spec, title: 'New reading task' });
    await expect(service.prepare(id)).rejects.toMatchObject({ code: 'CONFLICT' });
    service.registerRule({ ...rule, enabled: false });
    expect(() => service.assertReady(id)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(service.evidence(id)).toEqual(original);
  } finally {
    restarted?.database.close();
    initial.database.close();
    await rm(temp, { recursive: true, force: true });
  }
});

it('T13-C01 versions activation independently and keeps a frozen candidate stale across config reload', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'doself-evolution-activation-'));
  const file = join(temp, 'control.sqlite');
  const initial = open(file);
  let restarted: ReturnType<typeof open> | undefined;
  try {
    const rule = initial.seed();
    const { service } = initial;
    expect(service.listPlans()).toEqual([]);
    expect(() => service.setPlanActivation(taskId, { revision: 1, enabled: true }))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    service.registerRule(rule, { preserveActivation: true });
    const evaluated = await service.prepare(id);
    expect(evaluated?.report?.passed).toBe(true);
    expect(service.listPlans()).toEqual([{ taskId, title: spec.title, revision: 1, enabled: true }]);
    expect(service.setPlanActivation(taskId, { revision: 1, enabled: false })).toMatchObject({ revision: 2, enabled: false });
    expect(() => service.setPlanActivation(taskId, { revision: 1, enabled: true }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(() => service.assertReady(id)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    initial.database.close();
    restarted = open(file);
    const current = restarted.service;
    expect(current.registerRule(rule, { preserveActivation: true })).toMatchObject({ revision: 2, rule: { enabled: false } });
    expect(current.registerRule({ ...rule, hypothesis: 'Updated host rule' }, { preserveActivation: true }))
      .toMatchObject({ revision: 3, rule: { enabled: false } });
    expect(current.state(id)).toEqual({ required: true, stale: true, evidence: evaluated });
    expect(current.setPlanActivation(taskId, { revision: 3, enabled: true })).toMatchObject({ revision: 4, enabled: true });
    expect(() => current.assertReady(id)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(restarted.control.task(taskId).revision).toBe(1);
  } finally {
    restarted?.database.close();
    initial.database.close();
    await rm(temp, { recursive: true, force: true });
  }
});

it('T13-C02 saves the frozen plan across execution failure and writes the approval in the release transaction', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'doself-evolution-approved-'));
  const file = join(temp, 'control.sqlite');
  const first = open(file, async () => { throw new Error('private process error'); });
  let restarted: ReturnType<typeof open> | undefined;
  try {
    first.service.registerRule(first.seed());
    await expect(first.service.prepare(id)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    const frozen = first.service.evidence(id);
    expect(frozen?.planDigest).toBeDefined();
    expect(frozen?.report).toBeUndefined();
    first.database.close();
    restarted = open(file);
    const { control, service, releases } = restarted;
    const evaluated = await service.prepare(id);
    expect(evaluated?.planDigest).toBe(frozen?.planDigest);
    expect(evaluated?.report?.passed).toBe(true);
    expect(() => service.recordApproval(id)).toThrow(expect.objectContaining({ code: 'DENIED' }));
    const activate = (rollback: boolean) => {
      service.assertReady(id);
      return control.changeTask(taskId, 1, spec, task => {
        releases.saveDecision({ operation: 'approve', candidateId: id, taskId, fromRevision: 1, revision: task.revision,
          candidateDigest, evidenceRef: 'studio-evaluation', actor: 'local', at });
        expect(service.recordApproval(id)).toMatchObject({ taskId, revision: 2, planDigest: frozen?.planDigest,
          reportDigest: evaluated?.report?.digest });
        if (rollback) throw new Error('Injected interruption');
      });
    };
    expect(() => activate(true)).toThrow('Injected interruption');
    expect(control.task(taskId).revision).toBe(1);
    expect(releases.decisions(id)).toHaveLength(0);
    expect(service.evidence(id)?.approval).toBeUndefined();
    expect(activate(false).revision).toBe(2);
    restarted.database.close();
    restarted = open(file);
    expect(restarted.service.evidence(id)?.approval).toMatchObject({ taskId, revision: 2 });
    restarted.service.setPlanActivation(taskId, { revision: 1, enabled: false });
    expect(restarted.service.state(id)).toMatchObject({ stale: false, evidence: { approval: { revision: 2 } } });
    expect(restarted.database.diagnostics()).toMatchObject({ integrity: 'ok', foreignKeyErrors: 0 });
  } finally {
    restarted?.database.close();
    first.database.close();
    await rm(temp, { recursive: true, force: true });
  }
});

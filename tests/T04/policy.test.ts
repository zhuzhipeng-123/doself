import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ExecutionMaterial, ModelProfile } from '../../src/contracts/execution.js';
import { prepareModelInput } from '../../src/contracts/execution.js';
import { DomainError } from '../../src/contracts/index.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { createBudgetLedger } from '../../src/adapters/storage/budget.js';
import { inferDirect } from '../../src/adapters/models/direct.js';
import { selectModel } from '../../plugins/execution/policy.js';

it('T04-C03 applies A12 routing and scopes A11 input to the task and verified recipient', () => {
  const known: ModelProfile[] = ['deepseek', 'agnes', 'alternate'].map(provider => ({
    id: provider, provider, model: 'fixture', transport: 'direct', verified: true, credentialRef: 'test-only',
  }));
  const options: Parameters<typeof selectModel>[0] = { profiles: known, transport: 'direct', frequency: 'high', calls: 1 };
  expect(selectModel(options).map(item => item.id)).toEqual(['deepseek']);
  expect(selectModel({ ...options, frequency: 'low' }).map(item => item.id)).toEqual(['agnes']);
  expect(selectModel({ ...options, calls: 0 })).toEqual([]);
  expect(selectModel({ ...options, preferredId: 'alternate' }).map(item => item.id)).toEqual(['alternate']);
  expect(() => selectModel({ ...options, preferredId: 'unavailable' })).toThrow(/No permitted/);
  const materials: ExecutionMaterial[] = [
    { taskId: 'a', kind: 'public', text: 'public' }, { taskId: 'a', kind: 'collection', text: 'private-bookmark' },
    { taskId: 'a', kind: 'memory', text: 'private-memory' }, { taskId: 'a', kind: 'chat', text: 'private-chat' },
    { taskId: 'b', kind: 'collection', text: 'other-task' },
  ];
  const allowance = [{ taskId: 'a', profileId: 'deepseek', materialKinds: ['collection'] as const }];
  expect(prepareModelInput('a', 'deepseek', materials, []).map(item => item.text)).toEqual(['public']);
  expect(prepareModelInput('a', 'deepseek', materials, allowance).map(item => item.text)).toEqual(['public', 'private-bookmark']);
  expect(prepareModelInput('a', 'alternate', materials, allowance).map(item => item.text)).toEqual(['public']);
  expect(prepareModelInput('b', 'deepseek', materials, allowance)).toEqual([]);
});

it('T04-C03 holds an unreported charge across retry, restart and another request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'doself-budget-'));
  const file = join(directory, 'model.sqlite');
  let store = new SqliteControlStore(file);
  try {
    const build = () => createBudgetLedger(store.db, work => store.transaction(work));
    const ledger = build();
    ledger.authorize('shared', 10);
    const model: ModelProfile = {
      id: 'deepseek', provider: 'deepseek', model: 'fixture', transport: 'direct', verified: true,
      credentialRef: 'fixture', guaranteedMaxUnits: 7,
    };
    let finish!: () => void;
    const remote = vi.fn(async () => {
      await new Promise<void>(ready => { finish = ready; });
      throw new DomainError('RATE_LIMIT', 'Simulated provider response', true);
    });
    const input = { profile: model, budgetId: 'shared', requestId: 'first', taskId: 'a',
      materials: [{ taskId: 'a', kind: 'collection', text: 'private-bookmark' }] as const, grants: [] };
    const one = inferDirect(input, ledger, remote).catch(error => error);
    await expect(inferDirect({ ...input, requestId: 'second' }, ledger, remote))
      .rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    finish();
    expect(await one).toMatchObject({ code: 'RATE_LIMIT' });
    expect(remote).toHaveBeenCalledOnce();
    expect(remote).toHaveBeenCalledWith(model, []);
    store.close();
    store = new SqliteControlStore(file);
    const next = build();
    await expect(inferDirect(input, next, remote)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(inferDirect({ ...input, requestId: 'restarted' }, next, remote))
      .rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    await expect(inferDirect({ ...input, profile: { ...model, guaranteedMaxUnits: undefined } }, next, remote))
      .rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

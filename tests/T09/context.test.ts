import { expect, it } from 'vitest';
import { assembleContext } from '../../plugins/context/assemble.js';

it('T09-C02 freezes selection, deduplicates, and drops inaccessible or over-budget modules', () => {
  const global = { kind: 'global' } as const;
  const taskA = { kind: 'task', taskId: 'A' } as const;
  const input = {
    taskId: 'A', readGlobal: true, mandatory: ['constraints'], tokenBudget: 4,
    countTokens: (body: string) => body.split(/\s+/).length,
    modules: [
      { id: 'huge', revision: 1, scope: global, source: 'source-1', body: 'long '.repeat(100) },
      { id: 'constraints', revision: 4, scope: global, source: 'owner-setting', body: 'keep facts' },
      { id: 'duplicate', revision: 1, scope: taskA, source: 'run-A', body: 'keep facts' },
      { id: 'private', revision: 1, scope: { kind: 'task' as const, taskId: 'B' }, source: 'private-source', body: 'PRIVATE B' },
      { id: 'useful', revision: 2, scope: taskA, source: 'approval-4', body: 'small note' },
    ],
  };
  const result = assembleContext(input);
  expect(result.body).toEqual('keep facts\n\nsmall note');
  expect(result.snapshot).toMatchObject({ tokens: 4, transport: 'unknown',
    selected: [{ id: 'constraints', revision: 4, source: 'owner-setting' }, { id: 'useful', revision: 2 }],
    omitted: [{ id: 'huge', reason: 'budget' }, { id: 'duplicate', reason: 'duplicate', equivalent: { id: 'constraints' } },
      { id: 'private', reason: 'scope' }],
  });
  expect(JSON.stringify(result)).not.toContain('PRIVATE B');
  expect(JSON.stringify(result)).not.toContain('private-source');
  expect(assembleContext(input)).toEqual(result);
  expect(() => assembleContext({ ...input, tokenBudget: 1 })).toThrow(expect.objectContaining({ code: 'BUDGET_EXCEEDED' }));
  expect(() => assembleContext({ ...input, mandatory: ['missing'] })).toThrow(expect.objectContaining({ code: 'MISSING_DEP' }));
  expect(() => assembleContext({ ...input, readGlobal: false })).toThrow(expect.objectContaining({ code: 'DENIED' }));
});

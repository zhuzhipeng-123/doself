import { expect, it, vi } from 'vitest';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { sqliteStudioDevelopment } from '../../src/adapters/storage/studio-development.js';
import { createSqliteStudioStore } from '../../src/adapters/storage/studio.js';
import { openAiChat, studioModelSchema } from '../../src/adapters/models/openai-chat.js';
import { runStudioDevelopment } from '../../src/bootstrap/studio-development.js';
import { Control } from '../../src/control/index.js';
import { readingEditionPolicySchema } from '../../src/contracts/reading.js';
import type { StudioCandidate, StudioChange, StudioDevelopmentJob } from '../../src/contracts/studio.js';

it('T04-C03 finishes a saved provider receipt after recovery without another reservation or request', async () => {
  const store = new SqliteControlStore(':memory:');
  const control = new Control(store);
  try {
    const studio = createSqliteStudioStore(store.db, work => store.transaction(work));
    const jobs = sqliteStudioDevelopment(store.db, work => store.transaction(work));
    control.createTask('reading', { title: 'reading', kind: 'automation', timezone: 'UTC', modelBudget: 0,
      steps: [{ id: 'read', kind: 'deterministic', capability: 'fetch-feed@1' }] });
    control.createTask('studio', { title: 'studio', kind: 'agent', timezone: 'UTC', modelBudget: 1,
      steps: [{ id: 'develop', kind: 'model', capability: 'studio-model@1' }] });
    const at = new Date().toISOString();
    studio.save({ id: 'session', target: { taskId: 'reading', baseRevision: 1, title: 'reading', enabled: true },
      createdAt: at, status: 'model_ready', messages: [] });
    const { run } = control.startRun({ taskId: 'studio', triggerId: 'test', principal: 'local', cause: 'test', idempotencyKey: 'recover', hop: 0 });
    const model = studioModelSchema.parse({ provider: 'fixture', model: 'test', credentialEnv: 'DOSELF_CASE_NOT_SET',
      endpoint: 'https://example.com/chat', authorizedToSendStudioRequests: true, budgetId: 'test', authorizedTotalUnits: 2000,
      guaranteedMaxUnits: 2000, maxOutputTokens: 100 });
    const job: StudioDevelopmentJob = { sessionId: 'session', taskId: 'reading', baseRevision: 1, configurationHash: 'config',
      messages: [{ id: 'request', text: '选五篇' }], receipt: { provider: 'fixture', model: 'test', contextRef: 'context',
        usageTokens: 50, policy: { limit: 5, savedFirst: true } } };
    jobs.save(run.id, job);
    const budget = { reserve: vi.fn(), settle: vi.fn() };
    const chat = { ...openAiChat(model), transport: vi.fn() };
    const change = { id: 'candidate' } as StudioChange;
    const releases = { list: vi.fn(), prepare: vi.fn((_session, _policy, record?: (candidate: StudioCandidate) => void) => {
      record?.(change);
      return change;
    }), approve: vi.fn(), rollback: vi.fn() };
    const claimed = control.claim(run.id, 'worker');
    await runStudioDevelopment(claimed.run, claimed.lease, { filename: 'fixture.sqlite', control, jobs, budget, model, chat,
      configurationHash: 'config', releases, assess: async (_session, input) => ({ policy: readingEditionPolicySchema.parse(input) }) });
    expect(chat.transport).not.toHaveBeenCalled();
    expect(budget.reserve).not.toHaveBeenCalled();
    expect(jobs.get(run.id)?.candidateId).toBe('candidate');
    expect(control.run(run.id).state).toBe('succeeded');
  } finally { store.close(); }
});

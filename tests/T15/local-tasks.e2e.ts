import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import type { ReadingHttpPort } from '../../src/contracts/reading.js';
import type { TaskSummary } from '../../src/contracts/tasks.js';
import { service } from '../fixtures/reading-service.js';

type Evidence = ReturnType<ReadingHttpPort['evidence']>;

test('T15 production task entry discovers, executes, replaces and removes a local module', async ({ page }, info) => {
  const dir = await mkdtemp(join(tmpdir(), 'doself-local-tasks-edge-'));
  const config = join(dir, 'tasks.json');
  const sources = join(dir, 'sources.json');
  const provider = join(dir, 'fixture.mjs');
  const fixture = createServer((_req, res) => res.end(
    '<rss><channel><title>Fixture</title><item><title>Fixture article</title><link>https://example.com/article</link></item></channel></rss>'));
  let app: Awaited<ReturnType<typeof service>> | undefined;
  const endpoint = (path: string) => new URL(path, app!.endpoint).href;
  const details = async (id: string): Promise<Evidence> => (await page.request.get(endpoint(`/api/v1/runs/${id}`))).json();
  const cli = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['dist/src/bootstrap/cli.js', ...args], {
      env: { ...process.env, DOSELF_PORT: new URL(app!.endpoint).port },
    });
    return JSON.parse(stdout);
  };
  const publish = (version: string, add: number) => writeFile(provider, `export default {
    plugin: { manifest: { id: 'fixture-module', version: '${version}', apiMajor: 1, entry: 'fixture.mjs',
      provides: ['fixture.add@1', 'fixture.double@1'], requires: [], grants: [], ownedResources: [] },
      activate(scope) {
        scope.provide('fixture.add@1', ({ value }) => value + ${add});
        scope.provide('fixture.double@1', value => ({ total: value * 2 }));
      } },
    tasks: [{ id: 'fixture-task', input: { value: 3 }, spec: { title: '临时计算任务', kind: 'automation',
      timezone: 'UTC', modelBudget: 0, steps: [
        { id: 'add', kind: 'deterministic', capability: 'fixture.add@1' },
        { id: 'double', kind: 'deterministic', capability: 'fixture.double@1' },
      ] } }],
  };`);
  const task = page.getByRole('article').filter({ has: page.getByRole('heading', { name: '临时计算任务' }) });
  try {
    await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const address = fixture.address();
    if (!address || typeof address === 'string') throw new Error('Feed fixture did not bind');
    await writeFile(sources, JSON.stringify([{ id: 'fixture', name: 'Test feed', url: `http://127.0.0.1:${address.port}/rss` }]));
    await writeFile(config, JSON.stringify({ modules: ['fixture.mjs'] }));
    await publish('1.0.0', 1);
    app = await service(dir, sources, config);
    const list: { items: TaskSummary[] } = await cli('tasks', 'list');
    expect(list.items.find(item => item.task.id === 'fixture-task')).toMatchObject({ task: { revision: 1 }, moduleLoaded: true });
    await page.goto(endpoint('/reading?view=tasks'));
    const [started] = await Promise.all([
      page.waitForResponse(res => res.request().method() === 'POST' && res.url() === endpoint('/api/v1/tasks/fixture-task/runs')),
      task.getByRole('button', { name: '运行', exact: true }).click(),
    ]);
    expect(started.status()).toBe(202);
    const initial = (await started.json()).run.id as string;
    await expect.poll(async () => (await details(initial)).run.state).toBe('succeeded');
    const previous = await details(initial);
    expect(previous.events.filter(event => event.type === 'tool.exited').map(event => event.data)).toMatchObject([
      { capabilityId: 'fixture.add@1', stepId: 'add', versions: { 'fixture-module': '1.0.0' } },
      { capabilityId: 'fixture.double@1', stepId: 'double', versions: { 'fixture-module': '1.0.0' } },
    ]);
    expect(previous.events.at(-1)?.data).toMatchObject({ result: { total: 8 }, modelCalls: 0 });
    const originalReading: Evidence = await cli('reading', 'run', '--wait');
    expect(originalReading.edition?.articles[0]?.title).toBe('Fixture article');
    await publish('2.0.0', 4);
    await expect(promisify(execFile)(process.execPath, ['dist/src/bootstrap/start.js'], {
      env: { ...process.env, DOSELF_PORT: new URL(app.endpoint).port, DOSELF_DB: join(dir, 'test.sqlite'),
        DOSELF_TASK_MODULES_FILE: config },
      timeout: 10_000,
    })).rejects.toMatchObject({ stderr: expect.stringContaining('EADDRINUSE') });
    expect((await cli('tasks', 'list') as { items: TaskSummary[] }).items.find(item => item.task.id === 'fixture-task'))
      .toMatchObject({ task: { revision: 1 }, moduleLoaded: true });
    await task.getByRole('button', { name: '停用' }).click();
    await expect(task.getByRole('button', { name: '启用' })).toBeVisible();
    await app.close();
    app = undefined;

    app = await service(dir, sources, config);
    await page.goto(endpoint('/reading?view=tasks'));
    await expect(task.getByText('修订 2', { exact: true })).toBeVisible();
    await expect(task.getByRole('button', { name: '运行', exact: true })).toBeDisabled();
    const blocked = await page.request.post(endpoint('/api/v1/tasks/fixture-task/runs'), {
      headers: { Origin: new URL(app.endpoint).origin, 'Idempotency-Key': 'disabled-module' },
    });
    expect(blocked.status()).toBe(403);
    await task.getByRole('button', { name: '启用' }).click();
    await expect(task.getByRole('button', { name: '运行', exact: true })).toBeEnabled();
    const current: Evidence = await cli('tasks', 'run', 'fixture-task', '--wait');
    expect(current.run).toMatchObject({ revision: 2, state: 'succeeded', modelCalls: 0 });
    expect(current.events.at(-1)?.data.result).toEqual({ total: 14 });
    expect((await details(initial)).events).toEqual(previous.events);
    expect((await details(originalReading.run.id)).edition?.id).toBe(originalReading.edition?.id);
    expect((await cli('reading', 'run', '--wait')).run).toMatchObject({ state: 'succeeded', revision: 1 });
    await app.close();
    app = undefined;

    app = await service(dir, sources);
    await page.goto(endpoint('/reading?view=tasks'));
    await expect(task.getByText('模块未装载')).toBeVisible();
    await expect(task.getByRole('button', { name: '运行', exact: true })).toBeDisabled();
    expect((await details(current.run.id)).events).toEqual(current.events);
    const missing = await page.request.post(endpoint('/api/v1/tasks/fixture-task/runs'), {
      headers: { Origin: new URL(app.endpoint).origin, 'Idempotency-Key': 'missing-module' },
    });
    expect(missing.status()).toBe(403);
    expect(await missing.json()).toMatchObject({ code: 'DENIED', sanitizedMessage: '任务模块未装载' });
    const evidenceFile = info.outputPath('local-task-evidence.json');
    await mkdir(dirname(evidenceFile), { recursive: true });
    const runs = [previous, current, originalReading].map(({ run, events, edition }) => ({
      runId: run.id, taskId: run.taskId, revision: run.revision, state: run.state, modelCalls: run.modelCalls,
      events: events.filter(event => event.type === 'tool.exited' || event.type === 'run.succeeded')
        .map(({ eventId, type, data }) => ({ eventId, type, data })),
      ...(edition && { artifactId: edition.id }),
    }));
    await writeFile(evidenceFile, JSON.stringify({ nodeVersion: process.version, runs, disabled: blocked.status(),
      missing: missing.status(), oldEventsUnchanged: true }, null, 2));
  } finally {
    await app?.close();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

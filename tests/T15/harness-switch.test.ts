import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { agentModelSchema, studioModelSchema } from '../../src/adapters/models/openai-chat.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';

type App = Awaited<ReturnType<typeof createReadingApp>>;

it.skipIf(process.env.DOSELF_CODEX_TEST !== '1')('T15 switches the studio from real DSH to real Codex and resumes Codex', async () => {
  const npm = join(process.env.APPDATA ?? '', 'npm/node_modules/@openai');
  const codexPath = process.env.DOSELF_CODEX_TEST_EXE ?? join(npm,
    'codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/codex/codex.exe');
  const dshPath = process.env.DOSELF_DSH_DIR ?? join(process.env.APPDATA ?? '', 'npm/node_modules/@deepseek-ai/dsh');
  const [codexExecutable, dshInstall] = await Promise.all([realpath(codexPath), realpath(dshPath)]);
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'doself-harness-switch-')));
  const filename = join(directory, 'switch.sqlite');
  const endpoint = 'https://doself-harness-switch.invalid/v1/chat/completions';
  const credentialEnv = 'DOSELF_HARNESS_SWITCH_FIXTURE_KEY';
  const fixtureCredential = randomUUID();
  const requests = ['LOCAL_DSH_FRESH', 'LOCAL_CODEX_FRESH', 'LOCAL_CODEX_RESUMED', 'AGENT_DSH', 'AGENT_CODEX'];
  const model = { provider: 'local-fixture', model: 'synthetic-model', credentialEnv, endpoint,
    budgetId: 'harness-switch-fixture', authorizedTotalUnits: 12_000, guaranteedMaxUnits: 3000, maxOutputTokens: 100,
    authorizedToSendStudioRequests: true };
  const target = { taskId: 'reading', baseRevision: 1 };
  let received = 0;
  const intercepted = vi.fn<typeof fetch>(async (input, init) => {
    if (input !== endpoint) throw new Error('Fixture blocked an unexpected fetch target');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${fixtureCredential}`);
    const ordinal = ++received;
    const marker = requests[ordinal - 1];
    if (!marker) throw new Error('Fixture received an unexpected model retry');
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe(model.model);
    expect(body.messages[0].content).toContain(marker);
    const output = ordinal <= 3 ? { limit: ordinal + 2, savedFirst: true } : { answer: marker };
    return Response.json({ id: `fixture-receipt-${ordinal}`, model: model.model,
      choices: [{ message: { content: JSON.stringify(output) } }],
      usage: { total_tokens: 50, prompt_tokens: 30, completion_tokens: 20 } });
  });
  const errors: string[] = [];
  const appOptions = { filename, lockDigest: 'harness-switch-fixture', onError: (error: unknown) => {
    errors.push(error instanceof Error ? error.message : String(error));
  } };
  let app: App | undefined;

  async function develop(current: App, sessionId: string, ordinal: number, adapter: 'dsh' | 'codex', resumed: boolean) {
    current.studio.append(sessionId, { ...target, requestId: `message-${ordinal}`, text: requests[ordinal - 1] });
    const { run } = await current.development.develop(sessionId, { ...target, requestId: `develop-${ordinal}` });
    await current.idle();
    const evidence = current.evidence(run.id);
    expect(evidence.run, JSON.stringify({ errors, events: evidence.events })).toMatchObject({ state: 'succeeded', modelCalls: 1 });
    expect(intercepted).toHaveBeenCalledTimes(ordinal);
    expect(evidence.events.filter(event => event.type === 'run.model_requested')).toHaveLength(1);
    const harness = evidence.events.find(event => event.type === 'harness.completed');
    expect(harness).toMatchObject({ origin: 'harness', evidenceRef: expect.stringMatching(/^[0-9a-f]{64}$/),
      data: { adapter, resumed, exitCode: 0, sessionId: expect.any(String) } });
    if (adapter === 'codex') expect(Number(harness?.data.eventCount)).toBeGreaterThanOrEqual(4);
    const candidate = current.releases.list(sessionId).find(item => item.id === evidence.events.at(-1)?.data.candidateId);
    expect(candidate).toMatchObject({ sessionId, ...target, proposed: { limit: ordinal + 2, savedFirst: true }, releases: [] });
    return { evidence, nativeId: harness?.data.sessionId, harness, candidate };
  }

  try {
    for (const [key, leaf] of [['APPDATA', 'roaming'], ['LOCALAPPDATA', 'local'], ['TEMP', 'temp'], ['TMP', 'temp']] as const) {
      const empty = join(directory, leaf);
      await mkdir(empty, { recursive: true });
      vi.stubEnv(key, empty);
    }
    vi.stubEnv('DOSELF_DSH_DIR', dshInstall);
    vi.stubEnv(credentialEnv, fixtureCredential);
    vi.stubGlobal('fetch', intercepted);
    app = await createReadingApp({ ...appOptions, studioModel: studioModelSchema.parse({ ...model, harness: 'dsh' }) });
    const session = app.studio.create(target);
    const old = await develop(app, session.id, 1, 'dsh', false);
    expect(old.evidence.run.bindings.steps[0]?.capability).toBe('dsh-policy@1');
    await app.close();
    app = undefined;

    const codex = studioModelSchema.parse({ ...model, harness: 'codex', codexExecutable });
    app = await createReadingApp({ ...appOptions, studioModel: codex });
    const active = app.tasks.list().find(item => item.task.id === 'studio-development');
    const execution = active?.spec.settings?.execution;
    const hash = execution && typeof execution === 'object' && !Array.isArray(execution) ? execution.configurationHash : undefined;
    expect(hash).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));
    const home = join(directory, 'studio-sessions', session.id, String(hash), 'codex', 'codex-home');
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'config.toml'), [
      'web_search = "disabled"', 'project_doc_max_bytes = 0', 'check_for_update_on_startup = false',
      '[analytics]', 'enabled = false', '[feedback]', 'enabled = false', '[features]', 'apps = false', 'plugins = false', '',
    ].join('\n'));
    expect(app.studio.session(session.id).target).toMatchObject(target);
    expect(app.evidence(old.evidence.run.id)).toEqual(old.evidence);
    expect(app.releases.list(session.id)).toContainEqual(old.candidate);
    const fresh = await develop(app, session.id, 2, 'codex', false);
    expect(fresh.nativeId).not.toEqual(old.nativeId);
    expect(fresh.evidence.run.revision).toBe(old.evidence.run.revision + 1);
    expect(fresh.evidence.run.bindings.steps[0]?.capability).toBe('codex-policy@1');
    expect(fresh.evidence.run.bindings.settings).not.toEqual(old.evidence.run.bindings.settings);
    await app.close();
    app = undefined;

    const agentTaskId = 'harness-agent';
    const { provider, model: modelName, credentialEnv: credential, endpoint: address, maxOutputTokens,
      guaranteedMaxUnits, authorizedTotalUnits } = model;
    const agent = agentModelSchema.parse({ connection: { provider, model: modelName, credentialEnv: credential, endpoint: address,
      maxOutputTokens, guaranteedMaxUnits, authorizedTotalUnits, budgetId: 'ordinary-agent-harness-fixture' },
      authorizedTaskIds: [agentTaskId], defaultHarness: 'dsh', codexExecutable });
    app = await createReadingApp({ ...appOptions, studioModel: codex, agentModel: agent });
    const resumed = await develop(app, session.id, 3, 'codex', true);
    expect(resumed.nativeId).toBe(fresh.nativeId);
    expect(resumed.evidence.run.revision).toBe(fresh.evidence.run.revision);
    expect(resumed.evidence.run.bindings).toEqual(fresh.evidence.run.bindings);
    expect(app.evidence(old.evidence.run.id)).toEqual(old.evidence);
    expect(app.evidence(fresh.evidence.run.id)).toEqual(fresh.evidence);
    expect(app.releases.list(session.id)).toEqual(expect.arrayContaining([old.candidate, fresh.candidate, resumed.candidate]));
    app.tasks.createAgent({ taskId: agentTaskId, title: 'Native agent fixture', instruction: requests[3]! });
    const dshRun = app.tasks.start(agentTaskId, 'agent-dsh').run;
    await app.idle();
    const dshAgent = app.evidence(dshRun.id);
    expect(dshAgent).toMatchObject({ run: { revision: 1, state: 'succeeded', modelCalls: 1 },
      agent: { execution: { harness: 'dsh' }, reply: { answer: requests[3] } } });
    app.tasks.updateAgent(agentTaskId, { expectedRevision: 1, title: 'Native agent fixture', instruction: requests[4]!, harness: 'codex' });
    const codexRun = app.tasks.start(agentTaskId, 'agent-codex').run;
    await app.idle();
    const codexAgent = app.evidence(codexRun.id);
    expect(codexAgent).toMatchObject({ run: { revision: 2, state: 'succeeded', modelCalls: 1 },
      agent: { execution: { harness: 'codex' }, reply: { answer: requests[4] } } });
    for (const result of [dshAgent, codexAgent]) {
      expect(result.events.find(event => event.type === 'harness.completed')).toMatchObject({ origin: 'harness',
        evidenceRef: expect.stringMatching(/^[0-9a-f]{64}$/), data: { adapter: result.agent?.execution.harness, exitCode: 0 } });
    }
    expect(app.evidence(dshRun.id)).toEqual(dshAgent);
    expect(received).toBe(5);
    expect(errors).toEqual([]);
    const output = process.env.DOSELF_HARNESS_SWITCH_EVIDENCE;
    if (output) {
      const runs = [old, fresh, resumed].map(({ evidence, harness, candidate }) => ({
        runId: evidence.run.id, revision: evidence.run.revision, modelCalls: evidence.run.modelCalls,
        harness: harness?.data.adapter, nativeSessionId: harness?.data.sessionId, resumed: harness?.data.resumed,
        harnessEventId: harness?.eventId, harnessDigest: harness?.evidenceRef,
        candidateId: candidate?.id, candidateDigest: candidate?.digest,
      }));
      const agentRuns = [dshAgent, codexAgent].map(result => {
        const native = result.events.find(event => event.type === 'harness.completed');
        return { runId: result.run.id, revision: result.run.revision, harness: result.agent?.execution.harness,
          eventId: native?.eventId, evidenceRef: native?.evidenceRef, sessionId: native?.data.sessionId, modelCalls: result.run.modelCalls };
      });
      await writeFile(output, JSON.stringify({ studioSessionId: session.id, fixtureCalls: received, runs, agentRuns }, null, 2), { flag: 'wx' });
    }
  } finally {
    try {
      await app?.close();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 120_000);

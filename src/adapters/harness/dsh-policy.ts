import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join, resolve } from 'node:path';
import { DomainError } from '../../contracts/index.js';
import type { InferenceReceipt } from '../../contracts/execution.js';
import { runBoundedProcess } from '../process/bounded.js';

export async function runDshPolicy(options: { directory: string; prompt: string; sessionId?: string }, infer: () => Promise<InferenceReceipt>) {
  if (!process.env.APPDATA && !process.env.DOSELF_DSH_DIR) throw new DomainError('MISSING_DEP', 'DSH 安装不可用');
  const install = resolve(process.env.DOSELF_DSH_DIR ?? join(process.env.APPDATA!, 'npm/node_modules/@deepseek-ai/dsh'));
  let version;
  try { version = JSON.parse(await readFile(join(install, 'package.json'), 'utf8')).version; }
  catch { throw new DomainError('MISSING_DEP', 'DSH 安装不可用'); }
  if (version !== '0.1.0-rc.6') throw new DomainError('INCOMPATIBLE', '需要 DSH 0.1.0-rc.6');
  const root = options.directory;
  if (!isAbsolute(root) || (options.sessionId && !/^[a-zA-Z0-9-]{12,100}$/.test(options.sessionId))) {
    throw new DomainError('INVALID_INPUT', 'DSH requires a managed absolute workspace');
  }
  const home = join(root, 'harness-home');
  const workspace = join(root, 'work');
  const profile = join(home, 'profiles/doself');
  const plugin = join(profile, 'node_modules/doself-policy');
  await mkdir(plugin, { recursive: true });
  await mkdir(workspace, { recursive: true });
  if (await realpath(workspace) !== workspace || await realpath(plugin) !== plugin) throw new DomainError('DENIED', 'DSH requires an isolated home');
  const input = `prompt-${randomUUID()}.txt`;
  const disabled = ['hmr', 'llm-deepseek', 'llm-pi-ai', 'session-title-llm', 'session-telemetry-otel',
    'agent-instructions', 'tool-bash', 'tool-pwsh', 'tool-web', 'tool-subagent'];
  await Promise.all([
    copyFile(resolve('src/adapters/harness/dsh-policy-runner.mjs'), join(plugin, 'runner.mjs')),
    writeFile(join(plugin, 'package.json'), JSON.stringify({ name: 'doself-policy', type: 'module', main: 'runner.mjs' })),
    writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'doself', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } })),
    writeFile(join(profile, 'cordis.patch.yml'), disabled.map(id => `- id: ${id}\n  disabled: true\n`).join('') +
      '- insert:\n    - id: doself-policy\n      name: doself-policy\n'),
  ]);

  const sessionId = options.sessionId ?? randomUUID();
  await writeFile(join(workspace, input), options.prompt, { flag: 'wx' });
  const key = randomUUID();
  let call: Promise<InferenceReceipt> | undefined;
  let failure: unknown;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/infer' || req.headers.authorization !== `Bearer ${key}` || call) {
      res.writeHead(403).end();
      return;
    }
    call = infer();
    try {
      const output = await call;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: JSON.stringify(output.json) }));
    }
    catch (error) { failure = error; res.writeHead(502).end(); }
  });
  const allowed = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'COMSPEC', 'PATHEXT'];
  const env = Object.fromEntries(allowed.map(name => [name, process.env[name]]));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new DomainError('TRANSIENT', 'DSH bridge unavailable');
    let result;
    try {
      result = await runBoundedProcess(process.execPath, [join(install, 'lib/bin.js'), '--profile', 'doself'], {
        cwd: workspace, timeoutMs: 32000, maxBytes: 1024 * 1024,
        env: { ...env, DSH_HOME: home, DSH_PERMISSION_MODE: 'read-only', DSH_TELEMETRY_DISABLED: '1', USERPROFILE: root,
          DOSELF_POLICY_LOOPBACK: `http://127.0.0.1:${address.port}/infer`, DOSELF_POLICY_KEY: key, DOSELF_POLICY_SESSION: sessionId,
          DOSELF_POLICY_INPUT: input, DOSELF_POLICY_RESUME: options.sessionId ? '1' : '0' },
      });
    } catch (error) {
      await call?.catch(() => undefined);
      throw failure ?? error;
    }
    if (failure) throw failure;
    const marker = result.stdout.split(/\r?\n/).find(line => line.startsWith('{"doselfPolicy":'));
    const frame = marker && JSON.parse(marker);
    if (result.exitCode !== 0 || frame?.sessionId !== sessionId || frame?.outcome !== 'completed' || !call ||
        frame.resumed !== Boolean(options.sessionId) || !Number.isSafeInteger(frame.seq)) {
      throw new DomainError('INCOMPATIBLE', 'DSH 没有完成本机记录的候选回合');
    }
    return { inference: await call, sessionId, version, seq: Number(frame.seq), exitCode: result.exitCode,
      previousTurnSeq: Number(frame.previousTurnSeq), resumed: frame.resumed === true,
      evidence: createHash('sha256').update(marker || '').digest('hex') };
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>(ready => server.close(() => ready()));
    }
    await unlink(join(workspace, input));
  }
}

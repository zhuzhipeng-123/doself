import { mkdir, readFile, realpath, writeFile, copyFile, lstat } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { DomainError, parse } from '../../contracts/index.js';
import { z } from 'zod';
import { runBoundedProcess } from '../process/bounded.js';

const protocol = z.discriminatedUnion('kind', [
  z.strictObject({
    doself: z.literal(1), sessionId: z.string(), kind: z.literal('event'), seq: z.number().int().nonnegative(),
    type: z.enum(['tool/call', 'tool/result', 'assistant/message', 'turn/end']), data: z.record(z.string(), z.json()),
  }),
  z.strictObject({
    doself: z.literal(1), sessionId: z.string(), kind: z.literal('end'), seq: z.number().int().nonnegative(),
    resumed: z.boolean(), contextObserved: z.literal(true), nonceMatched: z.literal(true), previousTurnSeq: z.number().int(),
  }),
]);

const request = z.strictObject({
  root: z.string().min(1),
  sessionId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  context: z.string().min(1).max(2000),
  nonce: z.string().regex(/^[a-zA-Z0-9_-]{12,128}$/),
  resume: z.boolean().default(false),
});
const disabled = [
  'hmr', 'llm-deepseek', 'llm-pi-ai', 'session-title-llm', 'session-telemetry-otel',
  'agent-instructions', 'tool-bash', 'tool-pwsh', 'tool-web', 'tool-subagent',
];
const version = '0.1.0-rc.6';

export function parseNativeEvidence(stdout: string, sessionId: string) {
  const frames = stdout.split(/\r?\n/).filter(line => line.startsWith('{"doself":'))
    .map(line => parse(protocol, JSON.parse(line)));
  const end = frames.at(-1);
  if (end?.kind !== 'end' || frames.some(frame => frame.sessionId !== sessionId)) {
    throw new DomainError('INCOMPATIBLE', 'DSH session evidence is incomplete');
  }
  const events = frames.slice(0, -1);
  let previous = -1;
  for (const frame of events) {
    if (frame.kind !== 'event' || frame.seq <= previous) throw new DomainError('INCOMPATIBLE', 'Out-of-order DSH frames');
    previous = frame.seq;
  }
  const last = events.at(-1);
  if (end.seq !== previous || last?.kind !== 'event' || last.type !== 'turn/end' || last.data.reason !== 'completed') {
    throw new DomainError('INCOMPATIBLE', 'DSH did not provide the observed turn end');
  }
  return { end, events: events.filter(event => event.kind === 'event') };
}

/** Runs the local DSH transport with synthetic inputs and a deterministic model. */
export async function runDshFixture(input: z.input<typeof request>, signal?: AbortSignal) {
  const options = parse(request, input);
  if (!process.env.APPDATA && !process.env.DOSELF_DSH_DIR) throw new DomainError('MISSING_DEP', 'DSH install unavailable');
  const install = resolve(process.env.DOSELF_DSH_DIR ?? join(process.env.APPDATA!, 'npm/node_modules/@deepseek-ai/dsh'));
  let installed: { version?: string };
  try {
    installed = JSON.parse(await readFile(join(install, 'package.json'), 'utf8'));
  } catch {
    throw new DomainError('MISSING_DEP', 'DSH install unavailable');
  }
  if (installed.version !== version) throw new DomainError('INCOMPATIBLE', `DSH ${version} required`);
  const root = await realpath(options.root);
  const home = join(root, 'harness-home');
  const workspace = join(root, 'work');
  const fixture = join(workspace, 'fixture.txt');
  const info = await lstat(fixture);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 ||
      await realpath(workspace) !== workspace || await realpath(fixture) !== fixture) {
    throw new DomainError('DENIED', 'Use a regular local fixture in the issued workspace');
  }
  const profile = join(home, 'profiles/doself');
  const plugin = join(profile, 'node_modules/doself-runner');
  await mkdir(plugin, { recursive: true });
  if (await realpath(home) !== home || await realpath(plugin) !== plugin || basename(root) === '') {
    throw new DomainError('DENIED', 'An isolated DSH home is required');
  }
  await Promise.all([
    copyFile(resolve('src/adapters/harness/dsh-runner.mjs'), join(plugin, 'runner.mjs')),
    writeFile(join(plugin, 'package.json'), JSON.stringify({ name: 'doself-runner', type: 'module', main: 'runner.mjs' })),
    writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'doself', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } })),
    writeFile(join(profile, 'cordis.patch.yml'), disabled.map(id => `- id: ${id}\n  disabled: true\n`).join('') +
      '- insert:\n    - id: doself-runner\n      name: doself-runner\n'),
  ]);
  const inherit = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'COMSPEC', 'PATHEXT'];
  const env: NodeJS.ProcessEnv = Object.fromEntries(inherit.map(key => [key, process.env[key]]));
  Object.assign(env, {
    DSH_HOME: home, DSH_PERMISSION_MODE: 'read-only', DSH_TELEMETRY_DISABLED: '1', USERPROFILE: root,
    DOSELF_DSH_SESSION: options.sessionId, DOSELF_DSH_RESUME: options.resume ? '1' : '0',
    DOSELF_DSH_NONCE: options.nonce, DOSELF_DSH_CONTEXT: options.context,
  });
  const processResult = await runBoundedProcess(process.execPath, [join(install, 'lib/bin.js'), '--profile', 'doself'], {
    cwd: workspace, env, signal, timeoutMs: 25_000, maxBytes: 2 * 1024 * 1024,
  });
  if (processResult.exitCode !== 0) {
    throw new DomainError('INCOMPATIBLE', `Local DSH exited with ${processResult.exitCode}`);
  }
  const evidence = parseNativeEvidence(processResult.stdout, options.sessionId);
  return { ...evidence, adapter: 'dsh' as const, version, modelSource: 'fixture' as const, exitCode: 0 };
}

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { get } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { DomainError } from '../../contracts/index.js';
import type { DshWebPort, DshWebStatus } from '../../contracts/dsh-web.js';
import { inspectDshInstallation } from './dsh-install.js';

export function createDshWeb(filename: string, port: number): DshWebPort {
  const origin = `http://127.0.0.1:${port}`;
  let processHandle: ChildProcess | undefined;
  let starting: Promise<DshWebStatus> | undefined;
  let state: DshWebStatus['state'] = 'stopped';
  let closing = false;
  const terminal = new WeakMap<ChildProcess, Promise<void>>();

  async function status(): Promise<DshWebStatus> {
    if (state === 'ready') return { state, url: `${origin}/` };
    if (state === 'starting' || state === 'failed') return { state };
    return { state: (await inspectDshInstallation()).availability === 'installed' ? 'stopped' : 'missing' };
  }

  async function launch(): Promise<DshWebStatus> {
    const install = await inspectDshInstallation();
    if (install.availability !== 'installed') throw new DomainError('MISSING_DEP', 'DSH Web 需要兼容的本机 DSH 安装');
    const home = join(dirname(resolve(filename)), 'dsh-web');
    const workspace = join(home, 'workspace');
    await mkdir(workspace, { recursive: true });
    if (closing) throw new DomainError('DENIED', 'DoSelf 正在关闭');
    const env = Object.fromEntries(['PATH', 'SystemRoot', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE']
      .map(key => [key, process.env[key]]));
    const handle = spawn(process.execPath, [join(install.directory, 'lib/bin.js'), 'web', '--host', '127.0.0.1', '--port', String(port)],
      { cwd: workspace, env: { ...env, DSH_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    processHandle = handle;
    state = 'starting';
    const ended = new Promise<void>(done => handle.once('close', () => {
      if (processHandle === handle) { processHandle = undefined; state = closing ? 'stopped' : 'failed'; }
      done();
    }));
    terminal.set(handle, ended);
    handle.stderr.resume();
    try {
      await new Promise<void>((ready, reject) => {
        let tail = '';
        const timeout = setTimeout(() => finish(new DomainError('TIMEOUT', 'DSH Web 启动超时')), 20_000);
        const failed = () => finish(new DomainError('TRANSIENT', 'DSH Web 未能监听本机端口'));
        function finish(error?: Error) {
          clearTimeout(timeout);
          handle.stdout.off('data', receive);
          handle.stdout.resume();
          handle.off('close', failed);
          handle.off('error', failed);
          if (error) reject(error);
          else ready();
        }
        function receive(chunk: Buffer) {
          const lines = (tail + chunk.toString('utf8')).split(/\r?\n/);
          tail = (lines.pop() ?? '').slice(-1024);
          if (lines.some(line => line.trim() === `dsh web: ${origin}`)) finish();
        }
        handle.stdout.on('data', receive);
        handle.once('close', failed);
        handle.once('error', failed);
      });
      const reachable = await new Promise<boolean>((done, reject) => {
        get(origin, { signal: AbortSignal.timeout(4_000) }, response => {
          response.resume();
          done(response.statusCode === 200);
        }).once('error', reject);
      });
      if (!reachable || closing || processHandle !== handle) throw new DomainError('TRANSIENT', 'DSH Web 页面暂不可用');
      state = 'ready';
      return { state, url: `${origin}/` };
    } catch (error) {
      handle.kill();
      await ended;
      throw error;
    }
  }

  return { origin, status,
    start() {
      if (state === 'ready') return status();
      return starting ??= launch().finally(() => { starting = undefined; });
    },
    async close() {
      closing = true;
      const handle = processHandle;
      if (handle) { handle.kill(); await terminal.get(handle); }
      await starting?.catch(() => undefined);
    },
  };
}

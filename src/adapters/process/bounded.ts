import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { DomainError } from '../../contracts/index.js';

type ProcessOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs: number;
  maxBytes: number;
  input?: string;
};

export function runBoundedProcess(executable: string, args: string[], options: ProcessOptions) {
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new DomainError('DENIED', 'Process cancelled'));
      return;
    }
    const windows = process.platform === 'win32';
    const child = spawn(executable, args, { cwd: options.cwd, env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'], detached: !windows, windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    let killing: Promise<void> | undefined;

    function stop(reason: Error) {
      failure ??= reason;
      if (!child.pid || killing) return;
      const pid = child.pid;
      if (windows) {
        const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
        killing = new Promise<void>(done => execFile(taskkill, ['/pid', String(pid), '/t', '/f'],
          { timeout: 5_000, windowsHide: true }, error => {
            if (error && child.exitCode === null && child.signalCode === null) child.kill();
            done();
          }));
      } else {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure = error as Error;
        }
        killing = Promise.resolve();
      }
    }

    const timeout = setTimeout(() => stop(new DomainError('TIMEOUT', 'Process deadline elapsed')), options.timeoutMs);
    const abort = () => stop(new DomainError('DENIED', 'Process cancelled'));
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    function collect(chunks: Buffer[], chunk: Buffer) {
      size += chunk.length;
      if (size > options.maxBytes) stop(new DomainError('INVALID_INPUT', 'Process output exceeded its limit'));
      else chunks.push(chunk);
    }
    child.stdout.on('data', chunk => collect(stdout, chunk));
    child.stderr.on('data', chunk => collect(stderr, chunk));
    child.stdin.on('error', error => { failure ??= error; });
    child.stdin.end(options.input);
    child.on('error', error => { failure ??= error; });
    child.once('close', code => {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', abort);
      void Promise.resolve(killing).then(() => {
        if (failure) reject(failure);
        else resolve({ exitCode: code ?? -1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
      }, reject);
    });
  });
}

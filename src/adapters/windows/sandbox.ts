import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { release } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { DomainError, parse } from '../../contracts/index.js';
import { candidatePhases, sandboxEvidenceSchema } from '../../contracts/sandbox.js';
import type { CandidateSandbox, SandboxIdentity } from '../../contracts/sandbox.js';
import { runBoundedProcess } from '../process/bounded.js';

const cap = 65_536;
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const outputSchema = z.strictObject({ version: z.literal(1), phase: z.enum(candidatePhases), value: z.json() });

async function hashFile(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function unavailable() { return new DomainError('INCOMPATIBLE', '当前 Windows 候选隔离不可用'); }

export async function prepareWindowsSandbox(options: { launcher: string; stagingDirectory: string }) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !isAbsolute(options.launcher) || !isAbsolute(options.stagingDirectory)) {
    throw unavailable();
  }
  if (!(await lstat(options.launcher)).isFile() || (await lstat(options.launcher)).isSymbolicLink()) throw unavailable();
  const launcher = await realpath(options.launcher);
  const program = await realpath(process.execPath);
  const worker = await readFile(resolve('src/adapters/windows/candidate-worker.mjs'));
  await mkdir(options.stagingDirectory, { recursive: true });
  const stagingDirectory = await realpath(options.stagingDirectory);
  const identity: SandboxIdentity = { platform: 'win32', architecture: 'x64', release: release(),
    runtimeHash: await hashFile(program), launcherHash: await hashFile(launcher), workerHash: digest(worker) };

  const sandbox: CandidateSandbox = {
    environmentRef: digest(JSON.stringify(identity)),
    async run(phase, source, input, limits = {}) {
      const job = JSON.stringify({ phase, input });
      const timeout = limits.timeoutMs ?? 8_000;
      if (!candidatePhases.includes(phase) || !Number.isSafeInteger(timeout) || timeout < 100 || timeout > 30_000 ||
          Buffer.byteLength(source, 'utf8') > cap || Buffer.byteLength(job, 'utf8') > cap) {
        throw new DomainError('INVALID_INPUT', '候选脚本、输入或时间额度超出隔离协议');
      }
      const jobDir = await mkdtemp(join(stagingDirectory, 'bundle-'));
      const started = performance.now();
      try {
        const localLauncher = join(jobDir, 'launcher.exe');
        await Promise.all([
          copyFile(launcher, localLauncher, constants.COPYFILE_EXCL), copyFile(program, join(jobDir, 'node.exe'), constants.COPYFILE_EXCL),
          writeFile(join(jobDir, 'worker.mjs'), worker, { flag: 'wx' }), writeFile(join(jobDir, 'input.json'), job, { flag: 'wx' }),
          writeFile(join(jobDir, 'candidate.mjs'), source, { flag: 'wx' }),
        ]);
        const runtimeHash = await hashFile(join(jobDir, 'node.exe'));
        if (runtimeHash !== identity.runtimeHash || await hashFile(localLauncher) !== identity.launcherHash) throw unavailable();
        const result = await runBoundedProcess(localLauncher, [jobDir, String(timeout)], { cwd: jobDir,
          env: { SystemRoot: process.env.SystemRoot }, signal: limits.signal, timeoutMs: timeout + 8_000, maxBytes: cap * 2 });
        const record = /^DOSELF-SANDBOX-1 (\d+) (exited|timeout) ?([A-Za-z0-9+/=]*)\r?\n?$/.exec(result.stdout);
        if (result.exitCode !== 0 || !record) throw unavailable();
        if (record[2] === 'timeout') throw new DomainError('TIMEOUT', 'Windows 候选执行已超时');
        if (record[1] !== '0') throw new DomainError('INVALID_INPUT', `Windows 候选进程退出码 ${record[1]}`);
        const bytes = Buffer.from(record[3]!, 'base64');
        if (!bytes.length || bytes.length > cap) throw new DomainError('INVALID_INPUT', 'Windows 候选输出超过限制');
        let output: unknown;
        try { output = JSON.parse(bytes.toString('utf8')); }
        catch { throw new DomainError('INVALID_INPUT', 'Windows 候选输出缺少有效 JSON'); }
        const envelope = parse(outputSchema, output);
        if (envelope.phase !== phase) throw unavailable();
        return { phase, output: envelope.value, candidateHash: digest(source), inputHash: digest(job),
          evidenceHash: digest(bytes), elapsedMs: Math.round(performance.now() - started) };
      } finally {
        const target = await realpath(jobDir);
        if (dirname(target) !== stagingDirectory || !basename(target).startsWith('bundle-')) throw unavailable();
        await rm(target, { recursive: true, force: true });
      }
    },
  };
  return { identity, sandbox };
}

export async function openReadyWindowsSandbox(options: { launcher: string; stagingDirectory: string; evidenceFile: string }) {
  const evidenceInfo = await lstat(options.evidenceFile);
  if (!evidenceInfo.isFile() || evidenceInfo.isSymbolicLink() || evidenceInfo.size > 16_384) throw unavailable();
  const evidence = parse(sandboxEvidenceSchema, JSON.parse(await readFile(options.evidenceFile, 'utf8')));
  const { identity, sandbox } = await prepareWindowsSandbox(options);
  if (JSON.stringify(identity) !== JSON.stringify(evidence.identity)) throw unavailable();
  return sandbox;
}

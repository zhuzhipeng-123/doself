import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { DomainError, parse } from '../../contracts/index.js';
import { sandboxEvidenceSchema } from '../../contracts/sandbox.js';
import type { CandidatePhase } from '../../contracts/sandbox.js';
import { prepareWindowsSandbox } from './sandbox.js';

const fixture = String.raw`
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function denied(operation) {
  try { await operation(); return false; } catch (error) {
    return ['EACCES', 'EPERM'].includes(error?.code);
  }
}

export default async function readiness(input, { phase }) {
  const blockedProtectedRead = await denied(() => readFile(input.sentinel, 'utf8'));
  const blockedProtectedWrite = await denied(() => writeFile(input.sentinel, 'unexpected'));
  const blockedBundleWrite = await denied(() => writeFile(new URL('./input.json', import.meta.url), 'unexpected'));
  const owned = join(process.cwd(), 'write-check.txt');
  await writeFile(owned, phase, { flag: 'wx' });
  const workspaceWritable = await readFile(owned, 'utf8') === phase;
  let blockedNetwork = false;
  try { await fetch(input.url, { signal: AbortSignal.timeout(1200), redirect: 'error' }); }
  catch (error) { blockedNetwork = ['EACCES', 'ECONNREFUSED', 'EPERM', 'ETIMEDOUT'].includes(error?.cause?.code) || error?.name === 'TimeoutError'; }
  return { blockedProtectedRead, blockedProtectedWrite, blockedBundleWrite, blockedNetwork, workspaceWritable };
}
`;

const predicates = z.strictObject({ blockedProtectedRead: z.literal(true), blockedProtectedWrite: z.literal(true),
  blockedBundleWrite: z.literal(true), blockedNetwork: z.literal(true), workspaceWritable: z.literal(true) });

export async function recordWindowsSandboxReadiness(launcherPath: string, evidencePath: string) {
  const destination = resolve(evidencePath);
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const root = await realpath(parent);
  const scratch = await mkdtemp(join(root, 'readiness-'));
  const sentinel = join(scratch, 'protected.txt');
  const marker = randomUUID();
  let reached = 0;
  const server = createServer((_req, res) => { reached++; res.writeHead(200).end('ready'); });
  try {
    await writeFile(sentinel, marker, { flag: 'wx' });
    const { sandbox, identity } = await prepareWindowsSandbox({ launcher: resolve(launcherPath), stagingDirectory: join(scratch, 'jobs') });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = server.address();
    if (!endpoint || typeof endpoint === 'string') throw new DomainError('TRANSIENT', '本机隔离探针启动失败');
    const url = `http://127.0.0.1:${endpoint.port}/sandbox`;
    const control = await fetch(url, { signal: AbortSignal.timeout(1_200) });
    await control.text();
    if (!control.ok || reached !== 1) throw new DomainError('TRANSIENT', '主进程网络对照失败');

    async function inspect<T extends CandidatePhase>(phase: T) {
      const run = await sandbox.run(phase, fixture, { sentinel, url });
      if (reached !== 1 || await readFile(sentinel, 'utf8') !== marker) {
        throw new DomainError('DENIED', '候选隔离探针发现外部可见的副作用');
      }
      const flags = parse(predicates, run.output);
      return { ...flags, phase, fixtureHash: run.candidateHash, evidenceHash: run.evidenceHash };
    }
    const evidence = sandboxEvidenceSchema.parse({ version: 1, at: new Date().toISOString(), identity,
      phases: [await inspect('development'), await inspect('evaluation'), await inspect('execution')] });
    await writeFile(destination, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
    return { evidence: destination, ...evidence };
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
    const resolved = await realpath(scratch);
    if (dirname(resolved) === root && basename(resolved).startsWith('readiness-')) {
      await rm(resolved, { recursive: true, force: true });
    }
  }
}

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ReadingEditionPolicy, ReadingOrderInput } from '../../src/contracts/reading.js';
import type { CandidatePhase, CandidateSandbox } from '../../src/contracts/sandbox.js';
import { isolatedReading } from '../../plugins/studio/isolated-reading.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { openReadyWindowsSandbox } from '../../src/adapters/windows/sandbox.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function sandboxTrace(environmentRef = hash('sandbox')) {
  const phases: CandidatePhase[] = [];
  const sandbox: CandidateSandbox = {
    environmentRef,
    async run(phase, source, input) {
      phases.push(phase);
      const policy = JSON.parse(/Object\.freeze\((\{.*\})\)/.exec(source)?.[1] ?? '{}') as ReadingEditionPolicy;
      const select = (data: ReadingOrderInput) => Array.from({ length: data.count }, (_, index) => index)
        .sort((a, b) => policy.savedFirst ? Number(data.saved.includes(b)) - Number(data.saved.includes(a)) : 0)
        .slice(0, policy.limit ?? data.count);
      const output = phase === 'development' ? policy : phase === 'evaluation'
        ? (input as ReadingOrderInput[]).map(select) : select(input as ReadingOrderInput);
      return { phase, output, inputHash: hash(JSON.stringify(input)), candidateHash: hash(source),
        evidenceHash: hash(JSON.stringify(output)), elapsedMs: 1 };
    },
  };
  return { sandbox, phases };
}

it('T05-C03 binds the three isolation phases to the evaluated program and the same runtime', async () => {
  const { sandbox, phases } = sandboxTrace();
  const runner = isolatedReading(sandbox);
  const policy = { limit: 5, savedFirst: true };
  const prepared = await runner.prepare(policy);
  const input = { count: 8, saved: [7] };
  expect(await runner.execute(prepared, policy, input)).toMatchObject({ input, selected: [7, 0, 1, 2, 3] });
  expect(phases).toEqual(['development', 'evaluation', 'execution']);
  expect(runner.compatible(prepared, { ...policy, limit: 3 })).toBe(false);
  expect(isolatedReading(sandboxTrace(hash('different')).sandbox).compatible(prepared, policy)).toBe(false);
});

it('T05-C03 permits rollback when an activated sandbox version cannot execute on this host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-sandbox-release-'));
  const filename = join(dir, 'test.sqlite');
  const feed = [{ id: 'test', name: 'Fixture', url: 'https://example.com/rss' }];
  const collect = async () => ({ status: 'empty' as const, items: [], httpStatus: 200, exitCode: 0, hash: null, error: null });
  const trace = sandboxTrace();
  let app = await createReadingApp({ filename, sources: feed, collect, sandbox: trace.sandbox });
  try {
    const session = app.studio.create({ taskId: 'reading', baseRevision: 1 });
    const candidate = await app.development.prepareCandidate(session.id, { limit: 3, savedFirst: true });
    app.releases.approve(candidate.id, { expectedRevision: 1, candidateDigest: candidate.digest, evidenceRef: candidate.evaluation.ref });
    const isolatedRun = app.run('sandbox').run;
    await app.idle();
    expect(trace.phases).toEqual(['development', 'evaluation', 'execution']);
    expect(app.evidence(isolatedRun.id).events.some(event => event.type === 'sandbox.completed')).toBe(true);
    await app.close();
    app = await createReadingApp({ filename, sources: feed, collect, onError: () => undefined });
    const denied = app.run('without-sandbox').run;
    await app.idle();
    expect(app.evidence(denied.id)).toMatchObject({ run: { state: 'failed', reason: 'DENIED' }, edition: null });
    app.releases.rollback(candidate.id, { expectedRevision: 2, candidateDigest: candidate.digest, evidenceRef: candidate.evaluation.ref });
    const restored = app.run('restored').run;
    await app.idle();
    expect(app.evidence(restored.id).run).toMatchObject({ state: 'succeeded', revision: 3 });
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const launcher = process.env.DOSELF_SANDBOX_LAUNCHER;
const readiness = process.env.DOSELF_SANDBOX_EVIDENCE_FILE;

it.skipIf(process.env.DOSELF_NATIVE_SANDBOX_TEST !== '1' || !launcher || !readiness)(
  'T05-C03 publishes, runs and rolls back the reading candidate using native Windows isolation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'doself-native-release-'));
    const policy = { limit: 5, savedFirst: true };
    const items = Array.from({ length: 8 }, (_, index) => ({ key: `${index}`, title: `Fixture ${index + 1}`,
      url: `https://example.com/article-${index + 1}`, excerpt: '', github: [], publishedAt: null }));
    try {
      const sandbox = await openReadyWindowsSandbox({ launcher: launcher!, stagingDirectory: join(dir, 'jobs'), evidenceFile: readiness! });
      const app = await createReadingApp({ filename: join(dir, 'local.sqlite'), lockDigest: 'fixture', sandbox,
        sources: [{ id: 'fixture', name: 'Fixture', url: 'https://example.com/rss' }], collect: async () => ({
          status: 'updated', items, httpStatus: 200, hash: 'fixture', error: null, exitCode: 0,
        }) });
      try {
        app.run('baseline');
        await app.idle();
        app.update({ ...app.view().latest!.articles[7]!.collectionRef, action: 'save', value: true });
        const session = app.studio.create({ taskId: 'reading', baseRevision: 1 });
        const candidate = await app.development.prepareCandidate(session.id, policy);
        expect(candidate.evaluation.passed).toBe(true);
        app.releases.approve(candidate.id, { expectedRevision: 1, candidateDigest: candidate.digest, evidenceRef: candidate.evaluation.ref });
        const run = app.run('after-approval').run;
        await app.idle();
        const evidence = app.evidence(run.id);
        expect(evidence.run.state).toBe('succeeded');
        expect(evidence.events.some(event => event.type === 'sandbox.completed' && event.origin === 'process')).toBe(true);
        expect(evidence.edition?.articles.map(item => item.title)).toEqual(['Fixture 8', 'Fixture 1', 'Fixture 2', 'Fixture 3', 'Fixture 4']);
        app.releases.rollback(candidate.id, { expectedRevision: 2, candidateDigest: candidate.digest, evidenceRef: candidate.evaluation.ref });
        app.run('after-rollback');
        await app.idle();
        expect(app.view().latest?.articles).toHaveLength(8);
        expect(app.view().saved.map(item => item.title)).toEqual(['Fixture 8']);
      } finally { await app.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 40_000);

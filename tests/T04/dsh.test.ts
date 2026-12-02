import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runDshFixture, parseNativeEvidence } from '../../src/adapters/harness/dsh.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { Control } from '../../src/control/index.js';

it('T04-C04 rejects duplicate or uncorrelated DSH event sequences', () => {
  const ending = { doself: 1, sessionId: 'session', kind: 'event', seq: 7, type: 'turn/end', data: { reason: 'completed' } };
  const end = { doself: 1, sessionId: 'session', kind: 'end', seq: 7, resumed: false,
    contextObserved: true, nonceMatched: true, previousTurnSeq: -1 };
  const output = (...frames: object[]) => frames.map(frame => JSON.stringify(frame)).join('\n');
  expect(parseNativeEvidence(output(ending, end), 'session').end.seq).toBe(7);
  expect(() => parseNativeEvidence(output(ending, ending, end), 'session')).toThrow(/Out-of-order/);
  expect(() => parseNativeEvidence(output(ending, end), 'different')).toThrow(/incomplete/);
});

it.skipIf(process.env.DOSELF_DSH_TEST !== '1')('T04-C01 reads with the actual DSH tool and resumes a native session in a separate process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'DoSelf 验证 '));
  const store = new SqliteControlStore(join(root, 'state.sqlite'));
  const control = new Control(store);
  const sessionId = randomUUID();
  const nonce = randomUUID();
  const context = `Scoped verification ${randomUUID()}`;
  const work = join(root, 'work');
  try {
    await mkdir(work);
    await writeFile(join(work, 'fixture.txt'), nonce);
    control.createTask('dsh-verification', { title: 'DSH verification', kind: 'agent', timezone: 'Asia/Singapore',
      steps: [{ id: 'verify', kind: 'harness', capability: 'dsh-probe@1' }], modelBudget: 3 });
    const runIds: string[] = [];
    for (const resume of [false, true]) {
      const { run } = control.startRun({ taskId: 'dsh-verification', triggerId: 'probe', principal: 'local',
        cause: 'fixture', idempotencyKey: String(resume), hop: 0 });
      let { lease } = control.claim(run.id, 'dsh-test');
      const result = await runDshFixture({ root, sessionId, context, nonce, resume });
      expect(result).toMatchObject({ adapter: 'dsh', version: '0.1.0-rc.6', exitCode: 0, modelSource: 'fixture' });
      for (const frame of result.events) {
        lease = control.report(lease, { kind: 'event', type: `harness.${frame.type}`,
          data: { ...frame.data, nativeSessionRef: frame.sessionId, nativeSeq: frame.seq }, origin: 'harness' }).lease;
      }
      control.report(lease, { kind: 'succeeded', data: { nativeSessionRef: sessionId,
        lastSeq: result.end.seq, previousTurnSeq: result.end.previousTurnSeq, contextObserved: result.end.contextObserved,
        resumed: result.end.resumed, exitCode: result.exitCode, usageSource: result.modelSource } });
      runIds.push(run.id);
    }
    const first = control.events(runIds[0]!);
    const second = control.events(runIds[1]!);
    expect(first.find(evt => evt.type === 'harness.tool/result')?.data).toMatchObject({ nonceMatched: true, failed: false });
    expect(first.find(evt => evt.type === 'harness.assistant/message')?.data).toMatchObject({ usageSource: 'fixture' });
    expect(second.at(-1)?.data).toMatchObject({ nativeSessionRef: sessionId, resumed: true, contextObserved: true,
      previousTurnSeq: first.at(-1)?.data.lastSeq });
    expect(Number(second.at(-1)?.data.lastSeq)).toBeGreaterThan(Number(first.at(-1)?.data.lastSeq));
    if (process.env.DOSELF_DSH_EVIDENCE) {
      await writeFile(process.env.DOSELF_DSH_EVIDENCE, JSON.stringify({ first, second }, null, 2));
    }
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);

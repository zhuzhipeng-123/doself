import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createReadingApp } from '../../src/bootstrap/reading.js';

it('T12-C01/C02 isolates task and global review, records rejection and supports undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-dream-scopes-'));
  const app = await createReadingApp({ filename: join(dir, 'test.sqlite'),
    sources: [{ id: 'fixture', name: 'Fixture', url: 'https://example.com/rss' }],
    collect: async () => ({ status: 'empty', items: [], httpStatus: 200, hash: null, exitCode: 0, error: null }) });
  try {
    const item = (body: string, source: string) => ({ action: 'add' as const,
      claim: { kind: 'inference' as const, body, sources: [source] } });
    const reading = app.memory.change('reading', item('READING_PRIVATE', 'run-A'));
    const global = app.memory.change('global', item('GLOBAL_PREFERENCE', 'global-1'));
    const settings = app.dream.settings('reading');
    app.dream.configure({ scope: 'reading', revision: settings.revision, settings: { ...settings.settings, enabled: false } });
    expect(() => app.dream.start('disabled', 'reading')).toThrow(expect.objectContaining({ code: 'DENIED' }));
    const normal = app.run('normal').run;
    const reviewed = app.dream.start('manual', 'global').run;
    await app.idle();
    expect(app.evidence(normal.id).run.state).toBe('succeeded');
    expect(app.evidence(reviewed.id).run.state).toBe('succeeded');
    expect(app.dream.list('reading')).toEqual([]);
    const proposal = app.dream.list('global')[0]!;
    expect(proposal).toMatchObject({ memoryId: global.id, state: 'pending' });
    expect(JSON.stringify(proposal)).not.toContain('READING_PRIVATE');
    app.dream.decide({ id: proposal.id, action: 'approve' });
    expect(app.memory.list('global', '')[0]?.status).toBe('disabled');
    app.dream.decide({ id: proposal.id, action: 'undo' });
    expect(app.memory.list('global', '')[0]?.status).toBe('active');
    const next = app.dream.start('again', 'global').run;
    await app.idle();
    expect(app.evidence(next.id).run.state).toBe('succeeded');
    const reconsidered = app.dream.list('global').find(value => value.state === 'pending')!;
    app.dream.decide({ id: reconsidered.id, action: 'reject', explanation: 'Keep existing preference' });
    expect(app.dream.list('global').find(value => value.id === reconsidered.id)).toMatchObject({ state: 'rejected' });
    expect(app.memory.list('reading', '')).toEqual([reading]);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

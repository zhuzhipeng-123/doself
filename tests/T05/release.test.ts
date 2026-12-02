import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { feedCapability } from '../../src/contracts/reading.js';
import type { FeedItem } from '../../src/contracts/reading.js';
import { feedCheckTaskId } from '../../plugins/capabilities/index.js';

it('T05-C01 local settings slice approves and rolls back a revision while keeping saved articles', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'doself-studio-release-'));
  const items: FeedItem[] = Array.from({ length: 8 }, (_, index) => ({
    key: `fixture-${index + 1}`, title: `Article ${index + 1}`, url: `https://example.com/${index + 1}`,
    excerpt: '', publishedAt: null, github: [],
  }));
  const app = await createReadingApp({
    filename: join(directory, 'state.sqlite'),
    sources: [{ id: 'fixture', name: 'Fixture', url: 'https://example.com/feed' }],
    collect: async () => ({ status: 'updated', items, httpStatus: 200, exitCode: 0, hash: 'fixture', error: null }),
    lockDigest: 'fixture-lock',
  });
  try {
    const first = app.run('initial').run;
    await app.idle();
    const baseline = app.evidence(first.id);
    const original = baseline.edition!.articles[7]!;
    app.update({ ...original.collectionRef, action: 'save', value: true });
    const unrelated = app.checkCapability(feedCapability, 'first-health').run;
    await app.idle();
    expect(unrelated.taskId).toBe(feedCheckTaskId);

    const draft = app.studio.create({ taskId: 'reading', baseRevision: 1 });
    const local = app.releases.prepare(draft.id, { limit: 5, savedFirst: true });
    const concurrent = app.releases.prepare(draft.id, { limit: 4, savedFirst: false });
    expect(local.evaluation).toMatchObject({ passed: true, fixture: 'reading-edition-v1' });
    expect(local.evaluation.cases[0]?.proposed).toEqual(['article-8', 'article-1', 'article-2', 'article-3', 'article-4']);
    expect(() => app.releases.prepare(draft.id, { limit: 5, savedFirst: true, capabilities: [] })).toThrow();
    expect(() => app.releases.approve(local.id, { expectedRevision: 1, candidateDigest: local.digest, evidenceRef: 'bad' }))
      .toThrow();
    expect(app.view().task.revision).toBe(1);
    expect(app.view().latest?.articles).toHaveLength(8);
    const approval = { expectedRevision: 1, candidateDigest: local.digest, evidenceRef: local.evaluation.ref };
    const published = app.releases.approve(local.id, approval);
    expect(published).toMatchObject({ actor: 'local', revision: 2, candidateDigest: local.digest });
    expect(app.releases.approve(local.id, approval)).toEqual(published);
    expect(() => app.releases.approve(concurrent.id, {
      expectedRevision: 1, candidateDigest: concurrent.digest, evidenceRef: concurrent.evaluation.ref,
    })).toThrow();
    const after = app.run('approved').run;
    await app.idle();
    expect(app.evidence(after.id).edition?.articles.map(item => item.title))
      .toEqual(['Article 8', 'Article 1', 'Article 2', 'Article 3', 'Article 4']);
    expect(app.evidence(first.id).edition?.hash).toBe(baseline.edition?.hash);
    expect(app.checkCapability(feedCapability, 'second-health').run.revision).toBe(unrelated.revision);
    await app.idle();
    expect(app.releases.rollback(local.id, { expectedRevision: 2, candidateDigest: local.digest, evidenceRef: local.evaluation.ref }))
      .toMatchObject({ revision: 3, operation: 'rollback' });
    const rolledBack = app.run('rolled-back').run;
    await app.idle();
    expect(app.evidence(rolledBack.id).edition?.articles).toHaveLength(8);
    expect(app.view().saved.map(item => item.articleId)).toEqual([original.articleId]);
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

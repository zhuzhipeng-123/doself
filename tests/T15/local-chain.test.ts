import { expect, it } from 'vitest';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import type { OfferIssue } from '../../src/contracts/briefing.js';

const instant = '2026-12-01T14:00:00Z';
const route = { channel: 'feishu', account: 'a'.repeat(64), conversation: 'b'.repeat(64), principal: 'local' };
const items = Array.from({ length: 8 }, (_, index) => ({ key: `sample-${index + 1}`, title: `Agent sample ${index + 1}`,
  url: `https://example.com/article-${index + 1}`, excerpt: `This is the independently recorded text for article ${index + 1}.`, github: [], publishedAt: instant }));

it('T15 local chain links Studio, a stand-in channel, offer feedback, Dreaming and rollback', async () => {
  const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture', now: () => Date.parse(instant),
    sources: [{ id: 'fixture', name: 'Fixture', url: 'https://example.com/rss' }], collect: async () => ({ status: 'updated',
      items, hash: 'fixture', httpStatus: 200, exitCode: 0, error: null }), offers: { officialDomains: { fixture: ['example.com'] },
      minimumByUnit: {}, claims: [{ provider: 'fixture', campaignId: 'demo', round: 'sample', offerType: 'free-api', title: 'Fixture offer',
        officialUrl: 'https://example.com/offer', verifiedAt: instant, endsAt: '2026-12-03T00:00:00Z', models: ['sample'],
        eligibility: 'public', terms: 'Fixture only', requiresPayment: false }] } });
  const incoming = (id: number, text: string, account = route.account) => app.channels.receive(route.channel, { ...route, account, text,
    eventRef: id.toString(16).padStart(64, '0'), messageRef: (id + 300).toString(16).padStart(64, '0') });
  const tick = async () => { app.start(); await app.idle(); };
  try {
    const initial = app.run('reading').run;
    await app.idle();
    const saved = app.view().latest!.articles[7]!;
    app.update({ ...saved.collectionRef, action: 'save', value: true });
    const studio = app.studio.create({ taskId: 'reading', baseRevision: 1 });
    const candidate = await app.development.prepareCandidate(studio.id, { limit: 5, savedFirst: true });
    app.releases.approve(candidate.id, { expectedRevision: 1, candidateDigest: candidate.digest, evidenceRef: candidate.evaluation.ref });
    const active = app.run('published').run;
    await app.idle();
    expect(app.evidence(active.id).edition?.articles).toHaveLength(5);
    expect(app.evidence(active.id).edition?.articles[0]?.articleId).toBe(saved.articleId);
    expect(app.tasks.list().find(value => value.task.id === 'model-offers')?.task.revision).toBe(1);

    incoming(1, '演示');
    await tick();
    const interaction = app.interactions().find(value => value.state === 'open')!;
    expect(app.evidence(interaction.runId).run.state).toBe('waiting_user');
    incoming(2, `回复 ${interaction.id} 继续`, 'c'.repeat(64));
    await tick();
    expect(app.evidence(interaction.runId).run.state).toBe('waiting_user');
    incoming(3, `回复 ${interaction.id} 继续`);
    expect(incoming(3, `回复 ${interaction.id} 继续`).duplicate).toBe(true);
    await tick();
    expect(app.evidence(interaction.runId).events.filter(event => event.type === 'interaction.answered')).toHaveLength(1);

    incoming(4, '核对活动');
    await tick();
    const issue = app.briefings.list('offers')[0] as OfferIssue;
    expect(issue.items[0]).toMatchObject({ status: 'active', cost: 'unknown' });
    const target = issue.items[0]!;
    incoming(5, `反馈 ${issue.id} ${target.itemKey} 重复`);
    incoming(6, `反馈 ${issue.id} ${target.itemKey} 评分 4`);
    await tick();
    expect(app.briefings.feedbackFor(issue.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'duplicate', itemKey: target.itemKey }), expect.objectContaining({ kind: 'rating', score: 4 }),
    ]));

    const memory = app.memory.change('reading', { action: 'add', claim: { kind: 'inference', body: 'An obsolete inferred preference', sources: [issue.runId] } });
    app.dream.start('dream', 'reading');
    await app.idle();
    const review = app.dream.list('reading').find(item => item.memoryId === memory.id)!;
    app.dream.decide({ id: review.id, action: 'approve' });
    expect(app.memory.list('reading', '')[0]?.status).toBe('disabled');
    app.dream.decide({ id: review.id, action: 'undo' });
    expect(app.memory.list('reading', '')[0]?.status).toBe('active');

    app.releases.rollback(candidate.id, { expectedRevision: 2, candidateDigest: candidate.digest, evidenceRef: candidate.evaluation.ref });
    app.run('rollback');
    await app.idle();
    expect(app.view().latest?.articles).toHaveLength(8);
    expect(app.view().saved[0]?.articleId).toBe(saved.articleId);
    expect(app.evidence(initial.id).edition?.articles).toHaveLength(8);
    expect(app.evidence(issue.runId).briefing?.id).toBe(issue.id);
  } finally { await app.close(); }
});

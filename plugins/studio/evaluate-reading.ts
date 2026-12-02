import { createHash } from 'node:crypto';
import type { ReadingEditionPolicy } from '../../src/contracts/reading.js';
import type { StudioEvaluation, StudioEvaluationCase } from '../../src/contracts/studio.js';

const fixture = 'reading-edition-v1';
const inFeedOrder = Array.from({ length: 8 }, (_, index) => `article-${index + 1}`);
const samples = [
  { name: '末篇已收藏', order: inFeedOrder, saved: ['article-8'] },
  { name: '同组保持原顺序', order: inFeedOrder, saved: ['article-3', 'article-8'] },
  { name: '未收藏文章', order: inFeedOrder, saved: [] },
  { name: '空列表', order: [], saved: [] },
];

export function studioDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

type ReadingSelector = (items: { articleId: string }[], policy: Readonly<ReadingEditionPolicy>, saved: ReadonlySet<string>) =>
  { articleId: string }[];

function expectedOrder(order: readonly string[], saved: readonly string[], policy: ReadingEditionPolicy) {
  const ordered = policy.savedFirst ? [...order.filter(id => saved.includes(id)), ...order.filter(id => !saved.includes(id))] : [...order];
  return ordered.slice(0, policy.limit ?? ordered.length);
}

export function readingEvaluator(select: ReadingSelector, lockDigest: string) {
  const fixtureDigest = studioDigest(samples);
  const implementationDigest = studioDigest([String(select), String(expectedOrder), String(readingEvaluator)]);
  return (candidateDigest: string, baseline: ReadingEditionPolicy, proposed: ReadingEditionPolicy): StudioEvaluation => {
    const cases: StudioEvaluationCase[] = samples.map(sample => {
      const review = (policy: ReadingEditionPolicy) => {
        const items = sample.order.map(articleId => ({ articleId }));
        const actual = select(items, policy, new Set(sample.saved)).map(item => item.articleId);
        const expected = expectedOrder(sample.order, sample.saved, policy);
        const intact = items.every((item, index) => item.articleId === sample.order[index]);
        return { actual, passed: intact && JSON.stringify(actual) === JSON.stringify(expected) };
      };
      const before = review(baseline);
      const after = review(proposed);
      return { name: sample.name, baseline: before.actual, proposed: after.actual, passed: before.passed && after.passed };
    });
    const evidence = { fixture, fixtureDigest, implementationDigest, lockDigest, cases, passed: cases.every(result => result.passed) };
    return { ...evidence, ref: studioDigest({ candidateDigest, ...evidence }) };
  };
}

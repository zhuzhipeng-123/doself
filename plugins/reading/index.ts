import type { Plugin } from '../../src/contracts/index.js';
import { defaultReadingEdition, feedCapability, feedImplementationVersion, feedRequestSchema, feedResultSchema } from '../../src/contracts/reading.js';
import type { FeedItem, FeedRequest, FeedResult, FeedSource, EditionItem, ReadingEditionPolicy } from '../../src/contracts/reading.js';
import { parse } from '../../src/contracts/index.js';

export const wechatCatalog: FeedItem[] = [
  {
    key: 'T9_acg247gxzUNL4j5zrCw',
    title: 'Agent-Autoloop 的开源说明',
    url: 'https://mp.weixin.qq.com/s/T9_acg247gxzUNL4j5zrCw',
    excerpt: '',
    publishedAt: null,
    github: ['https://github.com/KKKKhazix/agent-autoloop'],
  },
  {
    key: 'MyNWZlURmO0xIxQpMOQZWg',
    title: 'AIHOT 免费 Token 活动监控介绍',
    url: 'https://mp.weixin.qq.com/s/MyNWZlURmO0xIxQpMOQZWg',
    excerpt: '',
    publishedAt: null,
    github: [],
  },
];

export const wechatCatalogId = 'wechat-articles';
export const defaultSources: FeedSource[] = [
  { id: wechatCatalogId, name: '数字生命卡兹克 · 公众号', url: 'https://mp.weixin.qq.com/s/T9_acg247gxzUNL4j5zrCw', section: 'wechat' },
  { id: 'aihot', name: 'AIHOT 精选摘要', url: 'https://aihot.news/feed.xml', section: 'news', originalLinks: true },
];

export function sectionForItem(source: FeedSource, item: FeedItem): FeedSource['section'] {
  if (source.id === 'aihot' && item.originalUrl && URL.canParse(item.originalUrl) &&
      new URL(item.originalUrl).hostname === 'mp.weixin.qq.com') return 'wechat';
  return source.section;
}

export function normalizeArticleUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    url.hash = '';
    const keys = [...url.searchParams.keys()].filter(key => /^(?:utm_\w+|fbclid|gclid)$/i.test(key));
    if (keys.length) keys.forEach(key => url.searchParams.delete(key));
    return url.href;
  } catch {
    return undefined;
  }
}

// Task-specific presentation policy. Keep collection and reading state independent of this list.
export function chooseEdition<T extends Pick<EditionItem, 'articleId'>>(
  inFeedOrder: T[], policy: Readonly<ReadingEditionPolicy> = defaultReadingEdition, saved: ReadonlySet<string> = new Set(),
): T[] {
  const ordered = policy.savedFirst
    ? [...inFeedOrder].sort((first, second) => Number(saved.has(second.articleId)) - Number(saved.has(first.articleId)))
    : inFeedOrder;
  return policy.limit === null ? ordered : ordered.slice(0, policy.limit);
}

export function feedPlugin(collect: (request: FeedRequest) => Promise<FeedResult>): Plugin {
  return {
    manifest: {
      id: 'reading-feed', version: feedImplementationVersion, apiMajor: 1, entry: 'plugins/reading/feed_cli.py',
      provides: [feedCapability], requires: [], grants: [], ownedResources: [],
    },
    activate(scope) {
      scope.provide(feedCapability, async raw => parse(feedResultSchema, await collect(parse(feedRequestSchema, raw))));
    },
  };
}

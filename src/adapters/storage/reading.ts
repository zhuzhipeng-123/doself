import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DomainError, parse } from '../../contracts/index.js';
import type { RunEvent } from '../../contracts/index.js';
import { defaultReadingEdition, localPrincipal, readingEditionKey, readingEditionPolicySchema } from '../../contracts/reading.js';
import type {
  Article, ArticleRef, Edition, EditionItem, FeedItem, FeedRequest, FeedSnapshot, FeedSource, ReadingAction,
  ReadingEditionPolicy, ReadingOrderEvidence, ReadingSection, SourceStatus, WechatAccount,
} from '../../contracts/reading.js';
import type { Run } from '../../contracts/control.js';

const schema = `
  CREATE TABLE IF NOT EXISTS reading_articles (
    id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE);
  CREATE TABLE IF NOT EXISTS reading_artifacts (
    id TEXT PRIMARY KEY, run_id TEXT UNIQUE REFERENCES runs(id), task_revision INTEGER NOT NULL,
    created_at TEXT NOT NULL, hash TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS reading_items (
    artifact_id TEXT NOT NULL REFERENCES reading_artifacts(id), item_key TEXT NOT NULL,
    article_id TEXT NOT NULL REFERENCES reading_articles(id), position INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(artifact_id, item_key));
  CREATE TABLE IF NOT EXISTS reading_sources (
    artifact_id TEXT NOT NULL, item_key TEXT NOT NULL, source_id TEXT NOT NULL, source_item_key TEXT NOT NULL,
    original_url TEXT NOT NULL, fetched_at TEXT NOT NULL,
    PRIMARY KEY(artifact_id, item_key, source_id, source_item_key),
    FOREIGN KEY(artifact_id, item_key) REFERENCES reading_items(artifact_id, item_key));
  CREATE TABLE IF NOT EXISTS reading_state (
    principal TEXT NOT NULL, article_id TEXT NOT NULL REFERENCES reading_articles(id),
    saved INTEGER NOT NULL DEFAULT 0, later_at TEXT, read_at TEXT, revision INTEGER NOT NULL,
    artifact_id TEXT NOT NULL, item_key TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(principal, article_id),
    FOREIGN KEY(artifact_id, item_key) REFERENCES reading_items(artifact_id, item_key));
  CREATE TABLE IF NOT EXISTS reading_feedback (
    id TEXT PRIMARY KEY, principal TEXT NOT NULL, artifact_id TEXT NOT NULL, item_key TEXT NOT NULL,
    action TEXT NOT NULL, value INTEGER NOT NULL, created_at TEXT NOT NULL,
    FOREIGN KEY(artifact_id, item_key) REFERENCES reading_items(artifact_id, item_key));
  CREATE TABLE IF NOT EXISTS reading_reminders (
    principal TEXT NOT NULL, article_id TEXT NOT NULL, later_at TEXT NOT NULL, due_at TEXT NOT NULL,
    PRIMARY KEY(principal, article_id, later_at),
    FOREIGN KEY(principal, article_id) REFERENCES reading_state(principal, article_id));
  CREATE TABLE IF NOT EXISTS reading_feed_state (
    source_id TEXT PRIMARY KEY, url TEXT NOT NULL, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS reading_wechat_accounts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, article_url TEXT NOT NULL UNIQUE, article_title TEXT, verified INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS reading_wechat_imports (
    article_id TEXT PRIMARY KEY REFERENCES reading_articles(id), account_id TEXT NOT NULL REFERENCES reading_wechat_accounts(id));
`;

type Cache = {
  status: SourceStatus;
  cachedAt?: string;
  items: FeedItem[];
  etag?: string;
  lastModified?: string;
};

type StoredArtifact = { id: string; runId: string | null; revision: number; createdAt: string; hash: string };
type ItemStorage = { artifact_id: string; item_key: string; body: string };

export class ReadingStore {
  constructor(private readonly db: DatabaseSync,
              private readonly normalize: (url: string) => string | undefined,
              private readonly choose: (items: EditionItem[], policy: ReadingEditionPolicy, saved: ReadonlySet<string>) => EditionItem[],
              private readonly sectionFor: (source: FeedSource, item: FeedItem) => ReadingSection | undefined) {}

  migrate() {
    this.db.exec(schema);
  }

  request(source: FeedSource): FeedRequest {
    const cache = this.cache(source);
    return { url: source.url, etag: cache?.etag, lastModified: cache?.lastModified, originalLinks: source.originalLinks };
  }

  sourceStatuses(sources: FeedSource[]): SourceStatus[] {
    return sources.flatMap(source => {
      const cache = this.cache(source);
      return cache ? [cache.status] : [];
    });
  }

  previewOrder(run: Readonly<Run>, snapshots: FeedSnapshot[], at: string) {
    const { policy, input } = this.planEdition(run, snapshots.map(snapshot => this.projectSource(snapshot, at)));
    return { policy, input };
  }

  complete(run: Readonly<Run>, snapshots: FeedSnapshot[], at: string, isolated?: ReadingOrderEvidence): RunEvent['data'] {
    const caches = snapshots.map(snapshot => this.projectSource(snapshot, at));
    for (const cache of caches) this.recordSource(cache);
    const sourceStatus = caches.map(cache => cache.status.status);
    if (sourceStatus.every(status => status === 'failed')) return { sourceStatus };
    const { merged, policy, input } = this.planEdition(run, caches);
    if (isolated && (JSON.stringify(isolated.input) !== JSON.stringify(input) ||
        new Set(isolated.selected).size !== isolated.selected.length ||
        isolated.selected.some(index => !Number.isInteger(index) || index < 0 || index >= input.count))) {
      throw new DomainError('CONFLICT', '独立执行后阅读收藏状态已变化');
    }
    const all: EditionItem[] = merged.map(([url, item]) => ({ ...item, articleId: this.articleId(url) }));
    const items = isolated ? isolated.selected.map(index => all[index]!)
      : this.choose(all, policy, new Set(input.saved.map(index => all[index]!.articleId)));
    const artifact = this.saveArtifact(run.id, run.revision, at, items);
    return { artifactId: artifact.id, artifactHash: artifact.hash, articleCount: items.length, sourceStatus,
      ...(isolated && { sandboxEvidenceRef: isolated.ref }) };
  }

  private planEdition(run: Readonly<Run>, caches: Cache[]) {
    const byUrl = new Map<string, Omit<EditionItem, 'articleId'>>();
    for (const cache of caches) {
      if (!cache.cachedAt) continue;
      for (const item of cache.items) {
        const url = this.normalize(item.originalUrl ?? item.url);
        if (!url) continue;
        const source = { id: cache.status.source.id, name: cache.status.source.name, originalUrl: item.originalUrl ?? item.url,
          feedUrl: cache.status.source.url, itemKey: item.key, fetchedAt: cache.cachedAt, section: this.sectionFor(cache.status.source, item) };
        const known = byUrl.get(url);
        if (known) {
          if (!known.sources.some(entry => entry.id === source.id && entry.itemKey === source.itemKey)) known.sources.push(source);
          known.github = [...new Set([...known.github, ...item.github])];
        } else {
          byUrl.set(url, { ...item, sources: [source] });
        }
      }
    }
    const configured = run.bindings.settings?.[readingEditionKey];
    const policy = configured === undefined ? defaultReadingEdition : parse(readingEditionPolicySchema, configured);
    const merged = [...byUrl.entries()];
    const saved: number[] = [];
    if (policy.savedFirst) {
      const statement = this.db.prepare(`SELECT s.saved FROM reading_state s JOIN reading_articles a ON s.article_id=a.id
        WHERE s.principal=? AND a.url=?`);
      merged.forEach(([url], index) => { if (statement.get(localPrincipal, url)?.saved === 1) saved.push(index); });
    }
    return { merged, policy, input: { count: merged.length, saved } };
  }

  latest(): Edition | null {
    const artifact = this.db.prepare('SELECT run_id FROM reading_artifacts WHERE run_id IS NOT NULL ORDER BY rowid DESC LIMIT 1').get();
    return artifact ? this.edition(String(artifact.run_id)) : null;
  }

  edition(runId: string): Edition | null {
    const found = this.db.prepare('SELECT * FROM reading_artifacts WHERE run_id=?').get(runId);
    if (!found) return null;
    const id = String(found.id);
    const articles = this.db.prepare('SELECT * FROM reading_items WHERE artifact_id=? ORDER BY position').all(id);
    return {
      id, runId, revision: Number(found.task_revision), createdAt: String(found.created_at), hash: String(found.hash),
      articles: articles.map(row => this.decorate(row as ItemStorage)),
    };
  }

  collection(which: 'saved' | 'later') {
    const predicate = which === 'saved' ? 's.saved=1' : 's.later_at IS NOT NULL';
    return this.db.prepare(`
      SELECT i.* FROM reading_state s
      JOIN reading_items i USING(artifact_id,item_key) WHERE s.principal=? AND ${predicate}
      ORDER BY s.updated_at DESC, s.article_id
    `).all(localPrincipal).map(row => this.decorate(row as ItemStorage));
  }

  manualWechat(): Article[] {
    const rows = this.db.prepare(`
      SELECT i.* FROM reading_items i JOIN reading_artifacts e ON e.id=i.artifact_id
      JOIN reading_articles a ON a.id=i.article_id
      WHERE a.url LIKE 'https://mp.weixin.qq.com/%' AND (e.run_id IS NULL OR
        EXISTS (SELECT 1 FROM reading_wechat_imports w WHERE w.article_id=a.id))
      ORDER BY e.rowid DESC
    `).all();
    const seen = new Set<string>();
    return rows.flatMap(row => {
      const id = String(row.article_id);
      if (seen.has(id)) return [];
      seen.add(id);
      return [this.decorate(row as ItemStorage)];
    });
  }

  wechatAccounts(): WechatAccount[] {
    return this.db.prepare('SELECT id, name, article_url, article_title, verified FROM reading_wechat_accounts').all().map(row => ({
      id: String(row.id), name: String(row.name), articleUrl: String(row.article_url),
      ...(row.article_title && { articleTitle: String(row.article_title) }),
      verified: row.verified === 1, imported: true,
    }));
  }

  saveWechatAccount(account: WechatAccount) {
    this.db.prepare('INSERT OR IGNORE INTO reading_wechat_accounts VALUES(?,?,?,?,?)')
      .run(account.id, account.name, account.articleUrl, account.articleTitle ?? null, Number(account.verified));
  }

  associateWechatArticle(articleId: string, accountId: string) {
    this.db.prepare('INSERT OR IGNORE INTO reading_wechat_imports VALUES(?,?)').run(articleId, accountId);
  }

  update(input: ReadingAction, now: string) {
    const item = this.db.prepare('SELECT article_id FROM reading_items WHERE artifact_id=? AND item_key=?')
      .get(input.artifactId, input.itemKey);
    if (!item) throw new DomainError('NOT_FOUND', 'Article reference not found');
    const id = String(item.article_id);
    const current = this.state(id);
    const saved = input.action === 'save' ? Number(input.value) : Number(current?.saved ?? 0);
    const laterAt = input.action === 'readLater' ? (input.value ? current?.later_at ?? now : null) : current?.later_at ?? null;
    const readAt = input.action === 'read' ? (input.value ? current?.read_at ?? now : null) : current?.read_at ?? null;
    if (saved === Number(current?.saved ?? 0) && laterAt === (current?.later_at ?? null) &&
        readAt === (current?.read_at ?? null)) return;
    this.db.prepare(`
      INSERT INTO reading_state VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(principal,article_id) DO UPDATE SET
      saved=excluded.saved, later_at=excluded.later_at, read_at=excluded.read_at,
      revision=reading_state.revision+1, artifact_id=excluded.artifact_id, item_key=excluded.item_key,
      updated_at=excluded.updated_at
    `).run(localPrincipal, id, saved, laterAt, readAt, 1, input.artifactId, input.itemKey, now);
    this.db.prepare('INSERT INTO reading_feedback VALUES (?,?,?,?,?,?,?)')
      .run(randomUUID(), localPrincipal, input.artifactId, input.itemKey, input.action, Number(input.value), now);
  }

  add(url: string, now: string, title?: string, section?: ReadingSection, sourceName?: string) {
    const canonical = this.normalize(url);
    if (!canonical) throw new DomainError('INVALID_INPUT', '请输入有效的 HTTP(S) 链接');
    const isWechat = /^https:\/\/mp\.weixin\.qq\.com\/s(?:\/[^/]+|\?)/.test(canonical);
    if (section === 'wechat' && !isWechat) throw new DomainError('INVALID_INPUT', '请粘贴微信公众号文章的原文链接');
    const articleId = this.articleId(canonical);
    if (this.state(articleId)?.saved === 1) return articleId;
    const known = this.db.prepare('SELECT artifact_id,item_key FROM reading_items WHERE article_id=? ORDER BY rowid DESC LIMIT 1')
      .get(articleId);
    if (known) {
      this.update({ artifactId: String(known.artifact_id), itemKey: String(known.item_key), action: 'save', value: true }, now);
      return articleId;
    }
    const item: EditionItem = { articleId, key: articleId, title: title || canonical, url: canonical,
      excerpt: '', publishedAt: null, github: new URL(canonical).hostname === 'github.com' ? [canonical] : [],
      sources: [{ id: 'manual', name: sourceName ?? (isWechat ? '公众号 · 手动收录' : '手动添加'),
        originalUrl: canonical, itemKey: articleId, fetchedAt: now, section: isWechat ? 'wechat' : undefined }] };
    const artifact = this.saveArtifact(null, 0, now, [item]);
    this.update({ artifactId: artifact.id, itemKey: articleId, action: 'save', value: true }, now);
    return articleId;
  }

  remind(now: number) {
    const day = 86_400_000;
    const limit = new Date(now - day).toISOString();
    const due = this.db.prepare(`
      SELECT article_id,later_at FROM reading_state
      WHERE principal=? AND later_at<=? AND read_at IS NULL
    `).all(localPrincipal, limit);
    for (const row of due) {
      const laterAt = String(row.later_at);
      this.db.prepare('INSERT OR IGNORE INTO reading_reminders VALUES (?,?,?,?)')
        .run(localPrincipal, String(row.article_id), laterAt, new Date(Date.parse(laterAt) + day).toISOString());
    }
  }

  reminders() {
    return this.db.prepare(`
      SELECT s.article_id, r.due_at, i.body FROM reading_reminders r
      JOIN reading_state s USING(principal,article_id,later_at)
      JOIN reading_items i USING(artifact_id,item_key)
      WHERE r.principal=? AND s.read_at IS NULL ORDER BY r.due_at
    `).all(localPrincipal).map(row => ({
      articleId: String(row.article_id), title: (JSON.parse(String(row.body)) as EditionItem).title, dueAt: String(row.due_at),
    }));
  }

  private articleId(url: string): string {
    const found = this.db.prepare('SELECT id FROM reading_articles WHERE url=?').get(url);
    if (found) return String(found.id);
    const id = randomUUID();
    this.db.prepare('INSERT INTO reading_articles VALUES (?,?)').run(id, url);
    return id;
  }

  private state(id: string) {
    return this.db.prepare('SELECT * FROM reading_state WHERE principal=? AND article_id=?').get(localPrincipal, id);
  }

  private cache(source: FeedSource): Cache | undefined {
    const row = this.db.prepare('SELECT body FROM reading_feed_state WHERE source_id=? AND url=?').get(source.id, source.url);
    return row ? JSON.parse(String(row.body)) as Cache : undefined;
  }

  private projectSource({ source, result }: FeedSnapshot, at: string): Cache {
    const previous = this.cache(source);
    const changed = result.status === 'updated' || result.status === 'empty' || result.status === 'catalog';
    const notModifiedWithoutCache = result.status === 'not_modified' && !previous?.cachedAt;
    const status: SourceStatus = {
      source, status: notModifiedWithoutCache ? 'failed' : result.status,
      fetchedAt: at,
      lastSuccessAt: result.status !== 'failed' && !notModifiedWithoutCache ? at : previous?.status.lastSuccessAt ?? null,
      httpStatus: result.httpStatus, hash: result.hash, exitCode: result.exitCode,
      error: notModifiedWithoutCache ? 'NO_CACHED_RESPONSE' : result.error,
    };
    return changed ?
      { status, items: result.items, cachedAt: at, etag: result.etag, lastModified: result.lastModified } :
      { ...previous, items: previous?.items ?? [], status };
  }

  private recordSource(cache: Cache) {
    const source = cache.status.source;
    this.db.prepare(`
      INSERT INTO reading_feed_state VALUES(?,?,?) ON CONFLICT(source_id)
      DO UPDATE SET url=excluded.url, body=excluded.body
    `).run(source.id, source.url, JSON.stringify(cache));
  }

  private saveArtifact(runId: string | null, revision: number, at: string, items: EditionItem[]): StoredArtifact {
    const id = randomUUID();
    const hash = createHash('sha256').update(JSON.stringify(items)).digest('hex');
    this.db.prepare('INSERT INTO reading_artifacts VALUES (?,?,?,?,?)').run(id, runId, revision, at, hash);
    const insertItem = this.db.prepare('INSERT INTO reading_items VALUES (?,?,?,?,?)');
    const insertSource = this.db.prepare('INSERT INTO reading_sources VALUES (?,?,?,?,?,?)');
    items.forEach((item, position) => {
      insertItem.run(id, item.articleId, item.articleId, position, JSON.stringify(item));
      for (const source of item.sources) {
        insertSource.run(id, item.articleId, source.id, source.itemKey, source.originalUrl, source.fetchedAt);
      }
    });
    return { id, runId, revision, createdAt: at, hash };
  }

  private decorate(row: ItemStorage): Article {
    const item = JSON.parse(row.body) as EditionItem;
    const state = this.state(item.articleId);
    const collectionRef: ArticleRef = { artifactId: row.artifact_id, itemKey: row.item_key };
    return {
      ...item, collectionRef, saved: state?.saved === 1, readLater: Boolean(state?.later_at),
      readAt: typeof state?.read_at === 'string' ? state.read_at : null,
    };
  }
}

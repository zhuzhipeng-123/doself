import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { StudioChange, StudioRelease, StudioSession } from '../../src/contracts/studio.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const json = (body: unknown) => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const limitText = (limit: number | null) => limit === null ? '不限' : `${limit} 篇`;

export function StudioReleases({ request, session }: { request: Request; session: StudioSession }) {
  const [changes, setChanges] = useState<StudioChange[]>([]);
  const [limit, setLimit] = useState('');
  const [savedFirst, setSavedFirst] = useState(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const path = `/api/v1/studio/sessions/${encodeURIComponent(session.id)}/candidates`;

  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await request<{ items: StudioChange[] }>(path, { signal });
    if (!signal?.aborted) setChanges(response.items);
  }, [path, request]);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法加载候选');
    });
    return () => controller.abort();
  }, [load]);

  async function submit(work: () => Promise<string>) {
    setPending(true);
    setResult('');
    setError('');
    try {
      setResult(await work());
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败');
    } finally {
      setPending(false);
    }
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit(async () => {
      const change = await request<StudioChange>(path, json({ limit: limit ? Number(limit) : null, savedFirst }));
      return change.evaluation.passed ? '候选已通过本机评测，等待批准。' : '评测失败，候选不可发布。';
    });
  }

  function decide(change: StudioChange, operation: StudioRelease['operation']) {
    void submit(async () => {
      const release = await request<StudioRelease>(`/api/v1/changes/${encodeURIComponent(change.id)}/${operation}`, json({
        expectedRevision: change.activeRevision, candidateDigest: change.digest, evidenceRef: change.evaluation.ref,
      }));
      const action = operation === 'approve' ? '已发布' : '已回退';
      return `${action}为修订 ${release.revision}。下次运行会使用这个版本。`;
    });
  }

  const stale = changes.some(change => change.activeRevision !== session.target.baseRevision);
  return <section className="studio-release" aria-label="阅读规则候选">
    <h3>阅读规则候选</h3>
    <p className="studio-state">手动调整当期收录的总篇数和排序。评测使用固定的合成文章。</p>
    <form className="studio-policy" onSubmit={prepare}>
      <label htmlFor="studio-reading-limit">每期篇数上限</label>
      <input id="studio-reading-limit" type="number" min={1} max={1600} value={limit} placeholder="不限"
        onChange={event => setLimit(event.target.value)} disabled={pending || stale} />
      <label className="studio-checkbox"><input type="checkbox" checked={savedFirst}
        onChange={event => setSavedFirst(event.target.checked)} disabled={pending || stale} /> 收藏优先</label>
      <button type="submit" className="run-button" disabled={pending || stale}>评测候选</button>
    </form>
    {stale && <p className="studio-state">如需继续修改，请用 @ 重新选择当前版本。</p>}
    {error && <p className="notice error" role="alert">{error}</p>}
    {result && <p className="studio-result" role="status">{result}</p>}
    {changes.map(change => {
      const approval = change.releases.find(release => release.operation === 'approve');
      const rollback = change.releases.find(release => release.operation === 'rollback');
      const label = rollback ? `已回退 · 修订 ${rollback.revision}` : approval ? `已发布 · 修订 ${approval.revision}`
        : change.activeRevision !== change.baseRevision ? '基线已变化'
          : change.evaluation.passed ? '评测通过 · 待批准' : '评测失败';
      return <article className="studio-change" key={change.id}>
        <p className="studio-result">{label}</p>
        <dl className="studio-diff">
          <dt>每期篇数</dt><dd>{limitText(change.baseline.limit)} → {limitText(change.proposed.limit)}</dd>
          <dt>收藏优先</dt><dd>{change.baseline.savedFirst ? '开启' : '关闭'} → {change.proposed.savedFirst ? '开启' : '关闭'}</dd>
        </dl>
        <details>
          <summary>查看评测和候选摘要</summary>
          <ul>{change.evaluation.cases.map(sample => <li key={sample.name}>
            {sample.name} · {sample.passed ? '通过' : '失败'} · {sample.baseline.length} → {sample.proposed.length} 篇
          </li>)}</ul>
          <p className="studio-state">候选摘要 <code>{change.digest}</code></p>
          <p className="studio-state">评测摘要 <code>{change.evaluation.ref}</code></p>
          {change.isolation && <dl className="studio-evidence">
            <dt>执行环境</dt><dd>Windows AppContainer</dd>
            <dt>候选脚本</dt><dd><code>{change.isolation.candidateHash}</code></dd>
            <dt>候选文件写入</dt><dd><code>{change.isolation.developmentRef}</code></dd>
            <dt>独立运行评测</dt><dd><code>{change.isolation.evaluationRef}</code></dd>
          </dl>}
        </details>
        <div className="article-actions">
          {!approval && change.evaluation.passed && change.activeRevision === change.baseRevision &&
            <button type="button" className="run-button" disabled={pending} onClick={() => decide(change, 'approve')}>批准发布</button>}
          {approval && !rollback && approval.revision === change.activeRevision &&
            <button type="button" className="quiet" disabled={pending} onClick={() => decide(change, 'rollback')}>回退到发布前</button>}
        </div>
      </article>;
    })}
  </section>;
}

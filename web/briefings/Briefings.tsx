import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { BriefingFeedback, OfferIssue, OfferItem, OfferStatus, OfferValidation } from '../../src/contracts/briefing.js';
import type { Run } from '../../src/contracts/control.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const path = '/api/v1/briefings/offers';
const statuses: Record<OfferStatus, string> = { unverified: '待核实', expired: '已过期', upcoming: '未开始',
  'eligibility-unknown': '资格待确认', 'below-threshold': '低于门槛', 'payment-required': '需要付款', active: '公告有效',
  'outside-policy': '超出配置范围', 'validity-unknown': '有效期待确认', 'value-unknown': '价值待确认' };
const validation: Record<OfferValidation, string> = { 'missing-credential': '缺少本账户凭证', ineligible: '当前活动不适用',
  'quota-unverified': '缺少免计费额度证据', 'quota-exhausted': '额度不足', 'rate-or-quota-unknown': '限流或额度待核对',
  denied: '鉴权或资格错误', 'timeout-unknown': '请求结果待核对', 'invalid-output': '响应未通过核验',
  'inference-confirmed': '指定模型核验通过', 'connection-failed': '连接失败', 'budget-denied': '预算不足' };
const sourceStatus: Record<string, string> = { updated: '已更新', empty: '本次无条目', not_modified: '未变化',
  failed: '抓取失败', 'rate-limited': '限流等待', fetched: '已读取', denied: '来源未授权' };

export function Briefings({ request, viewRun }: { request: Request; viewRun: (id: string) => void }) {
  const [items, setItems] = useState<OfferIssue[]>([]);
  const [issueId, setIssueId] = useState('');
  const [run, setRun] = useState<Run>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [probeReady, setProbeReady] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  const issue = items.find(item => item.id === issueId) ?? items[0];

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    request<{ items: OfferIssue[]; probeReady: boolean }>(path, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) { setItems(value.items); setProbeReady(value.probeReady); }
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [request]);

  async function start() {
    const signal = lifetime.current?.signal;
    if (pending || !signal || signal.aborted) return;
    setError('');
    setPending(true);
    try {
      const launched = await request<{ run: Run }>(`${path}/runs`, { method: 'POST', signal,
        headers: { 'Idempotency-Key': crypto.randomUUID() } });
      setRun(launched.run);
      for (let attempt = 0; attempt < 180 && !signal.aborted; attempt++) {
        const { run: current } = await request<{ run: Run }>(`/api/v1/runs/${launched.run.id}`, { signal });
        setRun(current);
        if (current.state === 'failed' && current.reason === 'MISSING_DEP') {
          throw new Error('缺少免费活动来源。配置 DOSELF_OFFERS_FILE 后可以重新生成。');
        }
        if (current.state === 'failed' || current.state === 'cancelled' || current.reason === 'RECONCILIATION_REQUIRED') {
          throw new Error('本次生成已暂停或结束，请打开运行证据查看原因。');
        }
        if (current.state === 'succeeded') {
          const latest = await request<{ items: OfferIssue[] }>(path, { signal });
          if (!signal.aborted) { setItems(latest.items); setIssueId(''); }
          return;
        }
        await new Promise(resolve => window.setTimeout(resolve, 500));
      }
      if (!signal.aborted) setError('本次生成仍在进行，可打开运行证据查看进度。');
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : '生成失败');
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }

  return <section className="briefing-panel">
    <div className="briefing-toolbar">
      <h2>免费模型活动</h2>
      <button type="button" className="run-button" disabled={pending} onClick={() => void start()}>{pending ? '生成中…' : '生成一期'}</button>
    </div>
    {error && <p role="alert" className="notice error">{error}</p>}
    {run && <button type="button" className="quiet" onClick={() => viewRun(run.id)}>查看本次运行证据</button>}
    {issue ? <>
      <label className="memory-scope">刊期 <select value={issue.id} onChange={event => setIssueId(event.target.value)}>
        {items.map((value, index) => <option key={value.id} value={value.id}>{value.issueDate} · 第 {items.length - index} 期</option>)}
      </select></label>
      <button type="button" className="quiet" onClick={() => viewRun(issue.runId)}>此刊运行记录</button>
      <Issue key={issue.id} issue={issue} request={request} probeReady={probeReady} viewRun={viewRun} />
    </> : <p className="empty">暂无刊期。</p>}
  </section>;
}

function Issue({ issue, request, probeReady, viewRun }: { issue: OfferIssue; request: Request; probeReady: boolean; viewRun: (id: string) => void }) {
  const [feedback, setFeedback] = useState<BriefingFeedback[]>([]);
  const [error, setError] = useState('');
  const [probing, setProbing] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    request<{ items: BriefingFeedback[] }>(`/api/v1/briefings/${issue.id}/feedback`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setFeedback(value.items); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [issue.id, request]);

  async function report(event: FormEvent<HTMLFormElement>, itemKey: string) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = new FormData(form);
    const kind = String(input.get('kind'));
    const text = String(input.get('text') ?? '').trim();
    const submitted = form.querySelector('button');
    if (submitted?.disabled) return;
    if (submitted) submitted.disabled = true;
    setError('');
    try {
      const saved = await request<BriefingFeedback>('/api/v1/briefings/feedback', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: crypto.randomUUID(), artifactId: issue.id,
          itemKey, kind, ...(kind === 'rating' ? { score: Number(text) } : { text: text || undefined }) }) });
      setFeedback(current => current.some(entry => entry.id === saved.id) ? current : [...current, saved]);
      form.reset();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '反馈提交失败');
    } finally {
      if (submitted) submitted.disabled = false;
    }
  }

  async function probe(itemKey: string) {
    if (probing) return;
    setProbing(itemKey);
    setError('');
    try {
      const result = await request<{ run: Run }>('/api/v1/briefings/offers/probes', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ artifactId: issue.id, itemKey, requestId: crypto.randomUUID() }) });
      viewRun(result.run.id);
    } catch (cause) { setError(cause instanceof Error ? cause.message : '核验无法启动'); }
    finally { setProbing(undefined); }
  }

  return <>
    {Boolean(issue.sources?.length) && <details className="studio-state">
      <summary>活动来源</summary>
      <ul>{issue.sources?.map(source => <li key={source.id}>{source.id} · {sourceStatus[source.status] ?? source.status}
        {source.claims > 0 && ` · ${source.claims} 条`}
        {source.retryAt && ` · ${new Date(source.retryAt).toLocaleString('zh-CN')} 后可重试`}</li>)}</ul>
    </details>}
    {error && <p role="alert" className="notice error">{error}</p>}
    {!issue.items.length && <p className="empty">本期没有符合条件的条目。</p>}
    <div className="article-stack">{issue.items.map(item => <article className="article" key={item.itemKey}>
      <h3>{item.title}</h3>
      <Offer item={item} />
      <div className="article-actions">
        {probeReady && (item.probeAvailable ?? item.status === 'active') && <button type="button" className="quiet" disabled={Boolean(probing)}
          onClick={() => void probe(item.itemKey)}>用获准模型核验</button>}
        {item.probeRunId && <button type="button" className="quiet" onClick={() => viewRun(item.probeRunId!)}>核验记录</button>}
      </div>
      <details>
        <summary>条目反馈{feedback.some(entry => entry.itemKey === item.itemKey) && ' · 已保存'}</summary>
        <form className="studio-form memory-form" onSubmit={event => void report(event, item.itemKey)}>
          <label>反馈类型<select name="kind"><option value="useful">值得保留</option><option value="duplicate">重复了</option>
            <option value="correction">纠错</option><option value="rating">评分</option></select></label>
          <label>说明或评分（1–5）<input name="text" maxLength={1500} /></label>
          <button className="quiet" type="submit">保存反馈</button>
        </form>
      </details>
    </article>)}</div>
  </>;
}

function Offer({ item }: { item: OfferItem }) {
  const type = { tokens: '赠送 Token', credit: '赠送额度', 'free-api': '免费 API', discount: '优惠' }[item.offerType];
  const evidence = item.sourceEvidence;
  const evidenceKind = evidence && { configured: '本机录入', 'official-json': '官方数据源', 'official-page': '官方页面引句', 'clue-json': '公开线索' }[evidence.kind];
  return <>
    <div className="article-meta"><span>{item.provider}</span><span>{type}</span><span>{statuses[item.status]}</span><span>修订 {item.revision}</span></div>
    <p className="excerpt">{item.terms}</p>
    <dl className="offer-facts">
      <dt>资格</dt><dd>{{ unknown: '未知', public: '公告面向公众', 'new-customer': '仅新客', restricted: '有条件' }[item.eligibility]}</dd>
      {Boolean(item.regions?.length) && <><dt>适用地区</dt><dd>{item.regions?.join('、')}</dd></>}
      <dt>截止</dt><dd>{item.endsAt ? new Date(item.endsAt).toLocaleString('zh-CN') : '未知'}</dd>
      {item.amount !== undefined && <><dt>额度</dt><dd>{item.amount} {item.unit}</dd></>}
      {evidence && <><dt>公告依据</dt><dd>{evidenceKind} · {new Date(evidence.checkedAt).toLocaleString('zh-CN')}
        {evidence.stale && ' · 待更新'}</dd></>}
      {item.accountAlias && <><dt>核验范围</dt><dd>{item.accountAlias} · {item.checkedModel}
        {item.checkedAt && ` · ${new Date(item.checkedAt).toLocaleString('zh-CN')}`}</dd></>}
      <dt>API</dt><dd>{{ untested: '待测', reachable: '可达', unreachable: '不可达' }[item.endpoint]}</dd>
      <dt>推理</dt><dd>{{ untested: '待测', succeeded: '成功', failed: '失败' }[item.inference]}</dd>
      <dt>本次费用</dt><dd>{{ unknown: '未知', 'verified-free': '账单显示免费', charged: '账单显示收费' }[item.cost]}
        {item.costEvidence && ` · ${item.costEvidence.amount} ${item.costEvidence.currency}`}</dd>
      {item.validation && <><dt>核验结果</dt><dd>{validation[item.validation]}</dd></>}
      {item.retryAt && <><dt>下次可核验</dt><dd>{new Date(item.retryAt).toLocaleString('zh-CN')}</dd></>}
    </dl>
    {item.reason && <p className="studio-state">{item.reason}</p>}
    <div className="article-actions">
      {item.officialUrl && <a href={item.officialUrl} target="_blank" rel="noreferrer">
        {evidence?.kind === 'clue-json' ? '待核对的官方链接' : '官方公告'} ↗</a>}
      {item.clueUrl && <a href={item.clueUrl} target="_blank" rel="noreferrer">发现线索 ↗</a>}
    </div>
  </>;
}

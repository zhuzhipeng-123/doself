import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { WechatAccount, WechatImport } from '../../src/contracts/reading.js';

const accountRoute = '/api/v1/reading/wechat/accounts';
type Request = <T>(path: string, options?: RequestInit) => Promise<T>;

export function WechatAccounts({ request, onImport }: { request: Request; onImport(): Promise<unknown> }) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [accounts, setAccounts] = useState<WechatAccount[]>();
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [searchError, setSearchError] = useState('');
  const [status, setStatus] = useState<{ message: string; failed?: boolean }>();
  const searchUrl = 'https://weixin.sogou.com/weixin?' + new URLSearchParams({ type: '1', query });

  useEffect(() => {
    const controller = new AbortController();
    request<{ items: WechatAccount[] }>(accountRoute + '?' + new URLSearchParams({ q: query }), { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setAccounts(result.items); })
      .catch(reason => {
        if (!controller.signal.aborted) setSearchError(reason instanceof Error ? reason.message : '搜索暂时不可用');
      });
    return () => controller.abort();
  }, [query, reload, request]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAccounts(undefined);
    setSearchError('');
    setQuery(input.trim());
    setReload(value => value + 1);
  }

  async function add(data: WechatImport) {
    setSaving(true);
    setStatus(undefined);
    try {
      const result = await request<WechatAccount>(accountRoute, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      });
      setStatus({ message: `已导入 ${result.name}，原文已收藏。` });
      setUrl('');
      setName('');
      setTitle('');
      setInput(result.name);
      setQuery(result.name);
      setAccounts(undefined);
      setSearchError('');
      setReload(value => value + 1);
      await onImport();
    } catch (reason) {
      setStatus({ message: reason instanceof Error ? reason.message : '导入失败，请重试', failed: true });
    } finally {
      setSaving(false);
    }
  }

  return <div className="wechat-accounts">
    <form className="link-form" onSubmit={search}>
      <label htmlFor="wechat-account-search" className="sr-only">公众号名称或账号 ID</label>
      <input type="search" id="wechat-account-search" placeholder="公众号名称或账号 ID"
        maxLength={100} value={input} onChange={event => setInput(event.target.value)} />
      <button type="submit">搜索公众号</button>
    </form>
    <p className="wechat-scope">搜索已导入和已核验的公众号。其他账号可在微信「搜一搜」查找，再复制任意一篇原文链接。</p>
    {query && <a href={searchUrl} target="_blank" rel="noreferrer">在搜狗微信搜索 ↗</a>}
    {searchError ? <p role="alert">{searchError}</p> : !accounts ? <p role="status">正在搜索公众号…</p> :
      accounts.length ? <ul className="wechat-account-results" aria-label="公众号结果">
        {accounts.map(account => <li key={account.id}>
          <div><strong>{account.name}</strong><span>{account.verified ? account.id : '手动收录'}</span></div>
          <div><a href={account.articleUrl} target="_blank" rel="noreferrer">查看原文 ↗</a>
            {account.imported ? <span>已导入</span> :
              <button type="button" className="quiet" disabled={saving}
                aria-label={`导入 ${account.name}`} onClick={() => void add({ url: account.articleUrl })}>导入</button>}</div>
        </li>)}
      </ul> : <p role="status">没有找到匹配的公众号。</p>}
    <form className="link-form wechat-form" onSubmit={event => { event.preventDefault(); void add({ url, name, title }); }}>
      <label htmlFor="wechat-import-url">原文链接</label>
      <input type="url" id="wechat-import-url" required placeholder="https://mp.weixin.qq.com/s/…" maxLength={4000}
        value={url} onChange={event => setUrl(event.target.value)} />
      <label htmlFor="wechat-import-name">公众号名称（无法识别时填写）</label>
      <input id="wechat-import-name" maxLength={100} value={name} onChange={event => setName(event.target.value)} />
      <label htmlFor="wechat-import-title">原文标题（选填）</label>
      <input id="wechat-import-title" maxLength={500} value={title} onChange={event => setTitle(event.target.value)} />
      <button type="submit" disabled={saving}>从原文导入公众号</button>
    </form>
    {status && <p role={status.failed ? 'alert' : 'status'}>{status.message}</p>}
  </div>;
}

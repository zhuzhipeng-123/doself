import { useEffect, useState } from 'react';
import type { DshWebStatus } from '../../src/contracts/dsh-web.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const endpoint = '/api/v1/dsh';

export function DshWeb({ request }: { request: Request }) {
  const [state, setState] = useState<DshWebStatus>();
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    request<DshWebStatus>(endpoint, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setState(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [request]);
  async function start() {
    setStarting(true); setError('');
    try { setState(await request<DshWebStatus>(endpoint, { method: 'POST' })); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'DSH Web 启动失败'); }
    finally { setStarting(false); }
  }
  return <section className="dsh-workspace">
    <header className="overview-header"><h2>DSH 工作区</h2>
      {state?.url && <a href={state.url} target="_blank" rel="noreferrer">在新标签页打开 ↗</a>}
    </header>
    <p className="studio-state">这里运行官方 DSH 网页，使用专用的本机工作目录。DSH 的模型在它自己的设置中管理。</p>
    {error && <p role="alert" className="notice error">{error}</p>}
    {state?.url ? <iframe title="DeepSeek Harness 网页" src={state.url}
      sandbox="allow-scripts allow-same-origin allow-forms allow-downloads" referrerPolicy="no-referrer" /> :
      state?.state === 'missing' ? <p role="status">本机缺少兼容的 DSH 安装。</p> :
        <button className="run-button" type="button" onClick={() => void start()} disabled={!state || starting}>
          {starting ? '正在启动 DSH' : '启动 DSH 网页'}
        </button>}
  </section>;
}

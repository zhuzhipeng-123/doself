import { useEffect, useState } from 'react';
import type { ChannelName, ChannelPort } from '../../src/contracts/channel.js';

type Status = ReturnType<ChannelPort['status']>;
const results = { pending: '待发', sending: '发送中', accepted: '平台确认', unknown: '待核实', failed: '失败' };
const states = { starting: '正在启动', ready: '桥接就绪', degraded: '需要检查', 'auth-required': '需要重新授权',
  stopped: '已停止', offline: '离线' };
const reasons: Record<string, string> = { auth: '需要重新授权', forbidden: '平台拒收', timeout: '超时', transport: '平台回执缺失',
  unsupported: '当前通道不支持', 'rate-limit': '平台限流', 'missing-context': '缺少会话上下文', 'loopback-unavailable': '本机服务不可用',
  'platform-disconnected': '平台已断开', 'missing-id': '缺少可重放的消息标识', 'spool-unavailable': '本机消息缓存不可用',
  'unsupported-runtime': '当前版本未受支持', disabled: '已停用' };
const label = (channel: ChannelName) => channel === 'feishu' ? '飞书' : channel === 'weixin' ? '微信' : channel;
const time = (value: string | number) => new Date(value).toLocaleString('zh-CN');

export function ChannelStatus({ request, viewRun }: { request: <T>(path: string, options?: RequestInit) => Promise<T>; viewRun: (id: string) => void }) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState('');
  const [changing, setChanging] = useState<string>();
  useEffect(() => {
    const load = () => request<Status>('/api/v1/channels').then(value => { setStatus(value); setError(''); })
      .catch(cause => setError(cause.message));
    void load();
    const timer = window.setInterval(() => void load(), 2500);
    return () => window.clearInterval(timer);
  }, [request]);
  async function toggle(channel: ChannelName, enabled: boolean) {
    setChanging(channel);
    try {
      await request(`/api/v1/channels/${channel}/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }) });
      setStatus(await request<Status>('/api/v1/channels'));
    } catch (cause) { setError(cause instanceof Error ? cause.message : '渠道设置无法保存'); }
    finally { setChanging(undefined); }
  }
  return <>
    <h2>手机渠道</h2>
    {error && <p role="alert" className="notice error">{error}</p>}
    {status?.runtimes.map((item, index) => <section className="article" key={`${item.channel}-${index}`}>
      <div className="briefing-toolbar"><h3>{label(item.channel)}</h3><button type="button" className="quiet" disabled={Boolean(changing)}
        onClick={() => void toggle(item.channel, !item.enabled)}>{item.enabled ? '停用' : '启用'}</button></div>
      <p>{item.enabled ? states[item.state] : '已停用'}{item.reason && item.reason !== 'disabled' && ` · ${reasons[item.reason]}`}
        {item.runtimeVersion && ` · ${item.runtimeVersion}`}{item.adapterVersion && ` / ${item.adapterVersion}`}</p>
      {item.lastInboundAt && <p className="studio-state">最近手机消息 {time(item.lastInboundAt)}</p>}
      {(Boolean(item.pendingIngress) || Boolean(item.rejectedIngress)) && <p className="studio-state">
        本机缓存 {item.pendingIngress ?? 0} 条待转发，{item.rejectedIngress ?? 0} 条被拒收</p>}
    </section>)}
    <h3>入站</h3>
    {status?.commands.length === 0 && <p className="empty">暂无飞书或微信消息。</p>}
    {status?.commands.map(item => <div className="run-row" key={item.id}><span>{label(item.channel)} · {item.detail ?? '待处理'}
      {item.replays ? ` · ${item.replays} 次重放` : ''}</span>
      {item.runId && <button type="button" className="quiet" onClick={() => viewRun(item.runId!)}>查看运行</button>}</div>)}
    <h3>投递</h3>
    {status?.deliveries.length === 0 && <p className="empty">暂无投递。</p>}
    {status?.deliveries.map(item => <button type="button" className="run-row" key={item.id} onClick={() => viewRun(item.runId)}>
      <span>{label(item.channel)} · {item.deliveryClass === 'proactive' ? '主动提醒' : '会话答复'} · {results[item.state]}
        {item.visibleConfirmedAt && ' · 本人确认收到'}{item.reason && ` · ${reasons[item.reason] ?? item.reason}`}
        {item.retryAt && ` · ${time(item.retryAt)} 后重试`}</span><span>查看运行</span></button>)}
  </>;
}

import { useEffect, useState } from 'react';
import type { Run } from '../../src/contracts/control.js';
import type { WorkspaceOverview } from '../../src/contracts/overview.js';
import { readWorkbenchLayout, workbenchShortcuts } from './workbench-layout.js';

export const runStateLabel: Record<Run['state'], string> = {
  queued: '排队中', running: '运行中', waiting_user: '等你确认', waiting_external: '等待外部响应',
  paused: '已暂停', succeeded: '已完成', failed: '运行失败', cancelled: '已取消',
};

const readiness = {
  enabled: '已启用', disabled: '已停用', 'module-unavailable': '模块未装载',
  'isolation-unavailable': '隔离环境不可用', 'model-unconfigured': '待配置模型',
};
const channelStates = {
  starting: '正在启动', ready: '桥接就绪', degraded: '需要检查',
  'auth-required': '待授权', stopped: '已停止', offline: '桥接离线',
};

function Integrations({ snapshot }: { snapshot: WorkspaceOverview }) {
  return <section className="overview-panel" aria-labelledby="overview-integrations-heading">
    <header><h2 id="overview-integrations-heading">接入状态</h2><a href="/?view=channels">渠道详情 →</a></header>
    <ul className="overview-list overview-integrations">
      {snapshot.channels.filter(channel => ['weixin', 'feishu'].includes(channel.channel)).map((item, index) =>
        <li key={item.channel + '-' + index}>
          <div className="overview-row-title"><strong>{item.channel === 'weixin' ? '微信 · OpenClaw' : '飞书'}</strong>
            <small>{[item.runtimeVersion, item.adapterVersion].filter(Boolean).join(' / ') ||
              (item.channel === 'weixin' ? '会话回复与投递' : '事件接收与消息回执')}</small></div>
          <span className={'overview-state ' + (item.enabled && item.state === 'ready' ? 'good' : 'caution')}>
            {item.enabled ? channelStates[item.state] : '已停用'}</span>
        </li>)}
      <li><div className="overview-row-title"><a href="/dsh">DSH</a><small>{[snapshot.dsh.version, ...snapshot.dsh.selectedFor].filter(Boolean).join(' · ') ||
        '本机执行器'}</small></div>
        <span className={'overview-state ' + (snapshot.dsh.availability === 'installed' ? 'good' : 'caution')}>
          {snapshot.dsh.availability === 'incompatible' ? '版本不兼容' : snapshot.dsh.availability === 'missing' ? '未找到安装'
            : snapshot.dsh.selectedFor.length ? '已装并选用' : '已装 · 待选用'}</span></li>
      {([['DeepSeek API', snapshot.deepseek], ['Agnes AI', snapshot.agnes]] as const).map(([name, provider]) => <li key={name}>
        <div className="overview-row-title"><strong>{name}</strong><small>{(provider?.configuredFor ?? []).join(' · ') || '模型供应商'}</small></div>
        <span className={'overview-state ' + (provider?.credentialReady ? 'good' : 'caution')}>{provider?.credentialReady ? '已配置凭证'
          : provider?.configuredFor.length ? '缺少凭证' : '未配置'}</span>
      </li>)}
    </ul>
  </section>;
}

export function Overview({ snapshot, error, retry }: { snapshot?: WorkspaceOverview; error: string; retry: () => void }) {
  const [layout, setLayout] = useState(readWorkbenchLayout);
  useEffect(() => {
    const refreshLayout = () => setLayout(readWorkbenchLayout());
    window.addEventListener('pageshow', refreshLayout);
    window.addEventListener('storage', refreshLayout);
    return () => {
      window.removeEventListener('pageshow', refreshLayout);
      window.removeEventListener('storage', refreshLayout);
    };
  }, []);
  const tasks = snapshot?.tasks ?? [];
  const visible = layout.tasks.flatMap(id => { const task = tasks.find(item => item.id === id); return task ? [task] : []; });

  return <section className="overview">
    <header className="overview-header workbench-header">
      <h1>工作台</h1>
      {snapshot?.mode === 'preview' && <span className="preview-badge">样例试用</span>}
      <a className="quiet workbench-settings-link" href="/?view=settings">首页配置</a>
    </header>
    {error && <p className="notice error" role="alert">{error}{' '}
      <button type="button" className="quiet workbench-retry" onClick={retry}>重新读取</button></p>}
    {!snapshot && !error && <p role="status">正在读取任务…</p>}
    {snapshot && <>
      <div className={'workbench-layout' + (layout.integrations && (visible.length || layout.shortcuts.length) ? ' with-integrations' : '')}>
        {(visible.length > 0 || layout.shortcuts.length > 0) && <section className="workbench-cards" aria-label="已固定的卡片">
          {visible.map(task => {
            const reading = task.id === 'reading';
            const url = reading ? '/reading' : task.id === 'model-offers' ? '/?view=briefings' : '/?view=tasks#task-' + task.id;
            return <article key={task.id} className="overview-panel workbench-card">
              <div className="workbench-card-heading"><h2><a href={url}>{task.title}</a></h2>
                <span className={'overview-state ' + (task.readiness === 'enabled' ? 'good' : 'caution')}>{readiness[task.readiness]}</span></div>
              {reading ? <div className="workbench-reading">
                <a href="/reading">最新一期 <strong>{snapshot.reading.articles}</strong></a>
                <a href="/reading?view=saved">收藏 <strong>{snapshot.reading.saved}</strong></a>
                <a href="/reading?view=later">稍后读 <strong>{snapshot.reading.later}</strong></a>
              </div> : <p className="studio-state">{task.kind === 'agent' ? 'Agent' : '自动化'}</p>}
              <a className="quiet" href={url}>{reading ? '打开阅读收藏' : task.id === 'model-offers' ? '查看免费活动' : '打开任务'} →</a>
            </article>;
          })}
          {layout.shortcuts.map(id => {
            const tool = workbenchShortcuts[id];
            return <article key={id} className="overview-panel workbench-card">
              <div className="workbench-card-heading"><h2><a href={tool.path}>{tool.title}</a></h2></div>
              <a className="quiet" href={tool.path}>{tool.label} →</a>
            </article>;
          })}
        </section>}
        {!visible.length && !layout.shortcuts.length && !layout.integrations && <p className="empty">工作台还没有卡片，可以在首页配置中添加。</p>}
        {layout.integrations && <Integrations snapshot={snapshot} />}
      </div>
    </>}
  </section>;
}

import { DomainError } from '../../contracts/index.js';
import type { ChannelCommand, ChannelRoute } from '../../contracts/channel.js';
import { channelDemoTaskId } from '../../contracts/channel.js';
import { offersTaskId } from '../../contracts/briefing.js';
import type { BriefingFeedback } from '../../contracts/briefing.js';
import { readingTaskId } from '../../contracts/reading.js';
import type { Inbound, Interaction, Reply, Run, StartRun } from '../../contracts/control.js';

type Routing = { route(runId: string): ChannelRoute | undefined; start(request: StartRun): { run: Run };
  getRun(id: string): Run; interactions(principal: string): Interaction[]; reply(answer: Reply): { runId: string; state: string };
  artifactRun(artifactId: string): string | undefined; itemKey(artifactId: string, item: string): string | undefined;
  feedback(value: Omit<BriefingFeedback, 'at'>): void;
  quotedRun(receipt: string, route: ChannelRoute): string | undefined;
  confirmDelivery(id: string, route: ChannelRoute, responseRef: string): string };
const commands = new Map([
  ['演示', channelDemoTaskId], ['开始阅读', readingTaskId], ['核对活动', offersTaskId],
]);

export function channelReplyValue(text: string, input: Interaction['input']): Inbound['payload'] {
  if (input?.kind === 'approval') {
    if (/^(同意|批准|yes)$/i.test(text)) return true;
    if (/^(拒绝|否|no)$/i.test(text)) return false;
    throw new DomainError('INVALID_INPUT', '审批答复必须是同意或拒绝');
  }
  if (input?.kind === 'number' || input?.kind === 'rating') {
    const value = Number(text);
    if (!Number.isFinite(value)) throw new DomainError('INVALID_INPUT', '请回复数字');
    return value;
  }
  if (input?.kind === 'multiple') return text.split(/[，,]/).map(value => value.trim()).filter(Boolean);
  return text;
}

export function dispatchChannel(command: ChannelCommand, ports: Routing): { runId?: string; detail: string; notify?: boolean } {
  const { channel, account, conversation, principal, text, replyTo } = command.inbound;
  const original = { channel, account, conversation, principal };
  const start = commands.get(text);
  if (start) {
    const { run } = ports.start({ taskId: start, triggerId: channel, principal, cause: 'channel',
      idempotencyKey: command.id, hop: 0 });
    return { runId: run.id, detail: '已启动' };
  }

  function own(id: string) {
    const route = ports.route(id);
    if (!route || route.channel !== channel || route.account !== account || route.conversation !== conversation || route.principal !== principal) {
      throw new DomainError('DENIED', '没有访问此会话运行的权限');
    }
  }

  const received = /^收到\s+([a-f0-9-]{36})$/i.exec(text);
  if (received?.[1]) return { runId: ports.confirmDelivery(received[1], original, command.id), detail: '已保存手机收件确认' };

  const progress = /^进度\s+([a-f0-9-]{36})$/i.exec(text);
  if (progress?.[1]) {
    own(progress[1]);
    const run = ports.getRun(progress[1]);
    return { runId: run.id, detail: `运行状态 ${run.state} · ${run.id}`, notify: true };
  }
  const answer = /^回复\s+(\S+)\s+(.+)$/s.exec(text);
  if (answer?.[1] && answer[2]) {
    const item = ports.interactions(principal).find(candidate => candidate.id === answer[1]);
    if (!item) throw new DomainError('NOT_FOUND', '回复编号不存在');
    own(item.runId);
    const result = ports.reply({ interactionId: item.id, responseId: command.id, principal,
      target: item.target, value: channelReplyValue(answer[2].trim(), item.input) });
    return { runId: result.runId, detail: '已接收回复' };
  }
  const feedback = /^反馈\s+(\S+)\s+(\S+)\s+(值得|重复|纠错|评分)(?:\s+(.+))?$/s.exec(text);
  if (feedback?.[1] && feedback[2] && feedback[3]) {
    const runId = ports.artifactRun(feedback[1]);
    if (!runId) throw new DomainError('NOT_FOUND', '反馈对应的刊期不存在');
    own(runId);
    const kind = feedback[3] === '值得' ? 'useful' : feedback[3] === '重复' ? 'duplicate' : feedback[3] === '评分' ? 'rating' : 'correction';
    const note = feedback[4]?.trim();
    if ((kind === 'correction' && !note) || (note?.length ?? 0) > 1500) {
      throw new DomainError('INVALID_INPUT', '纠错需填写有效说明');
    }
    if (kind === 'rating' && (!note || !/^[1-5]$/.test(note))) throw new DomainError('INVALID_INPUT', '评分需填写 1 至 5');
    const itemKey = ports.itemKey(feedback[1], feedback[2]);
    if (!itemKey) throw new DomainError('NOT_FOUND', '反馈条目不存在');
    ports.feedback({ id: command.id, artifactId: feedback[1], itemKey, kind,
      ...(kind === 'rating' ? { score: Number(note) } : { text: note }) });
    return { runId, detail: '已保存条目反馈', notify: true };
  }
  if (replyTo) {
    const runId = ports.quotedRun(replyTo, original);
    if (runId) {
      own(runId);
      const open = ports.interactions(principal).filter(item => item.runId === runId &&
        (item.state === 'open' || item.response?.responseId === command.id));
      if (open.length !== 1) throw new DomainError('CONFLICT', '请附上要回复的请求编号');
      const item = open[0]!;
      const result = ports.reply({ interactionId: item.id, responseId: command.id, principal,
        target: item.target, value: channelReplyValue(text, item.input) });
      return { runId: result.runId, detail: '已接收引用答复' };
    }
  }
  throw new DomainError('INVALID_INPUT', '请发送演示、开始阅读、核对活动、进度、回复或反馈');
}

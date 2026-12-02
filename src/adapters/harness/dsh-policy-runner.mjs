import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import { installModelSelection } from '@deepseek-ai/dsh-agent';

export const name = 'doself-policy';
export const inject = ['llm', 'agents', 'sessions', 'sessionPersistence', 'systemPrompt', 'tools'];
const selection = { provider: 'doself-policy', model: 'approved-policy-provider' };

class PolicyModel extends LlmAdapter {
  async *stream() {
    const result = await fetch(process.env.DOSELF_POLICY_LOOPBACK, { method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${process.env.DOSELF_POLICY_KEY}` }, signal: AbortSignal.timeout(23000) });
    if (!result.ok) throw new Error('Policy inference failed');
    const model = await result.json();
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: model.text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function run(ctx) {
  const sessionId = process.env.DOSELF_POLICY_SESSION;
  const prompt = await readFile(resolve(process.env.DOSELF_POLICY_INPUT), 'utf8');
  const resume = process.env.DOSELF_POLICY_RESUME === '1';
  await ctx.get('loader')?.await();
  const options = { agentOptions: selection,
    setup(agentContext) {
      installModelSelection(agentContext, { current: selection, assembled: undefined });
      agentContext.systemPrompt.section({ name: 'doself-policy', order: 5, text: 'Process the issued declarative DoSelf policy input.' });
      agentContext.tools.restrict({ allow: [] });
      agentContext.tools.guard(() => 'No tool access is granted for declarative policy generation');
    } };
  const { agent } = resume ? await ctx.agents.resume({ ...options, resumeSessionId: sessionId })
    : await ctx.agents.create({ ...options, sessionId, meta: { cwd: resolve('.') } });
  await agent.whenIdle();
  const previousTurnSeq = agent.session.events.findLast(event => event.type === 'turn/end')?.seq ?? -1;
  if (resume && previousTurnSeq < 0) throw new Error('DSH session could not be resumed');
  agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }));
  await agent.whenIdle();
  await ctx.sessions.flush(agent.session);
  const end = agent.session.events.findLast(event => event.type === 'turn/end');
  if (end?.data.reason.kind !== 'completed' || end.seq <= previousTurnSeq) throw new Error('DSH native turn incomplete');
  process.stdout.write(JSON.stringify({ doselfPolicy: 1, sessionId, seq: end.seq, outcome: 'completed', resumed: resume,
    previousTurnSeq }) + '\n');
}

export function apply(ctx) {
  ctx.llm.registerAdapter([selection.provider], new PolicyModel());
  const exit = ctx.get('appExit');
  run(ctx).then(() => exit(0), () => exit(1));
}

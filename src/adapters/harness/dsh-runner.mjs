import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import { installModelSelection } from '@deepseek-ai/dsh-agent';

export const name = 'doself-runner';
export const inject = ['llm', 'agents', 'sessions', 'sessionPersistence', 'systemPrompt', 'tools'];

const sessionId = process.env.DOSELF_DSH_SESSION;
const resume = process.env.DOSELF_DSH_RESUME === '1';
const context = process.env.DOSELF_DSH_CONTEXT;
const selection = { provider: 'doself-fixture', model: 'local-fixture' };
const readName = 'fixture.txt';
let sawContext = false;
let readNonce = false;

function frame(data) {
  process.stdout.write(JSON.stringify({ doself: 1, sessionId, ...data }) + '\n');
}

class LocalModel extends LlmAdapter {
  async *stream(options) {
    sawContext = options.system?.includes(context) ?? false;
    if (!sawContext) throw new Error('Scoped Context missing');
    const toolResults = options.messages.flatMap(message => message.content).filter(block => block.type === 'tool-result');
    readNonce ||= toolResults.some(result => JSON.stringify(result).includes(process.env.DOSELF_DSH_NONCE));
    const block = readNonce
      ? { type: 'text', text: 'Fixture confirmed' }
      : { type: 'tool-call', id: 'doself-read', name: 'read', arguments: JSON.stringify({ file_path: readName }) };
    yield { type: 'block-start', index: 0, blockType: block.type };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 2 } };
    yield { type: 'finish', reason: { kind: readNonce ? 'stop' : 'tool-calls' } };
  }
}

async function run(ctx) {
  await ctx.get('loader')?.await();
  const options = {
    agentOptions: selection,
    setup(agentContext) {
      installModelSelection(agentContext, { current: selection, assembled: undefined });
      agentContext.systemPrompt.section({ name: 'doself-context', order: 5, text: context });
      agentContext.tools.restrict({ allow: ['read'] });
      agentContext.tools.guard(call => {
        if (call.name !== 'read' || call.arguments?.file_path !== readName) return 'Only the issued fixture can be read';
        return undefined;
      });
    },
  };
  const { agent } = resume
    ? await ctx.agents.resume({ ...options, resumeSessionId: sessionId })
    : await ctx.agents.create({ ...options, sessionId, meta: { cwd: resolve('.') } });
  await agent.whenIdle();
  const previousSeq = agent.session.events.at(-1)?.seq ?? -1;
  const previousEnd = agent.session.events.findLast(event => event.type === 'turn/end')?.seq ?? -1;
  if (resume && previousEnd < 0) throw new Error('Session did not restore its prior turn');
  ctx.on('session/event', (session, event) => {
    if (session.id !== sessionId || event.seq <= previousSeq) return;
    const { seq, type, data } = event;
    if (type === 'tool/call') frame({ kind: 'event', seq, type, data: { name: data.name, callId: data.callId } });
    if (type === 'tool/result') {
      const output = JSON.stringify(data.message);
      frame({ kind: 'event', seq, type, data: { failed: Boolean(data.error),
        outputHash: createHash('sha256').update(output).digest('hex'),
        nonceMatched: output.includes(process.env.DOSELF_DSH_NONCE) } });
    }
    if (type === 'assistant/message') frame({ kind: 'event', seq, type,
      data: { usage: data.usage ?? null, usageSource: 'fixture' } });
    if (type === 'turn/end') frame({ kind: 'event', seq, type, data: { reason: data.reason.kind } });
  });
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: resume ? 'Recall the issued fixture.' : 'Read the issued fixture.' }],
    source: { kind: 'user' },
  }));
  await agent.whenIdle();
  await ctx.sessions.flush(agent.session);
  const end = agent.session.events.findLast(event => event.type === 'turn/end');
  if (!sawContext || !readNonce || !end || end.seq <= previousSeq || end.data.reason.kind !== 'completed') {
    throw new Error('Harness did not complete the issued local verification');
  }
  frame({ kind: 'end', seq: end.seq, resumed: resume, contextObserved: sawContext, nonceMatched: readNonce,
    previousTurnSeq: previousEnd });
}

export function apply(ctx) {
  ctx.llm.registerAdapter([selection.provider], new LocalModel());
  const exit = ctx.get('appExit');
  run(ctx).then(() => exit(0), error => {
    process.stderr.write(String(error.stack ?? error.message) + '\n');
    exit(1);
  });
}

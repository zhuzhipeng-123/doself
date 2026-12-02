import assert from "node:assert/strict";
import { LlmAdapter, createUserMessage } from "@deepseek-ai/dsh-llm";
import { installModelSelection } from "@deepseek-ai/dsh-agent";

export const name = "fixture-runner";
export const inject = ["llm", "agents", "sessions", "sessionPersistence", "systemPrompt"];

// A deterministic model double. The runtime, tool dispatch, and session log are real.
class FixtureAdapter extends LlmAdapter {
  async *stream(options) {
    assert.ok(options.system?.includes("fixture-context-v1"), "Missing scoped system section");
    const results = options.messages.flatMap(message => message.content).filter(block => block.type === "tool-result");
    const previous = results.at(-1);
    let block;
    if (!previous) {
      block = { type: "tool-call", id: "fixture-call", name: "read", arguments: JSON.stringify({file_path: "fixture.txt"}) };
    } else if (process.env.PROBE_EDIT === "1" && results.length === 1 && process.env.PROBE_ACTION === "create") {
      assert.ok(JSON.stringify(previous).includes(process.env.PROBE_NONCE));
      block = { type: "tool-call", id: "fixture-edit", name: "edit", arguments: JSON.stringify({
        file_path: "fixture.txt", old_string: "limit=8", new_string: "limit=5"
      }) };
    } else {
      assert.ok(results.some(result => JSON.stringify(result).includes(process.env.PROBE_NONCE)));
      block = { type: "text", text: "Fixture read confirmed" };
    }
    yield { type: "block-start", index: 0, blockType: block.type };
    yield { type: "block-end", index: 0, block };
    yield { type: "usage", usage: { inputTokens: 7, outputTokens: 2 } };
    yield { type: "finish", reason: { kind: block.type === "tool-call" ? "tool-calls" : "stop" } };
  }
}

function record(value) {
  process.stdout.write(JSON.stringify({ fixture: true, ...value }) + "\n");
}

async function drive(ctx) {
  await ctx.get("loader")?.await();
  const sessionId = process.env.PROBE_SESSION;
  const resume = process.env.PROBE_ACTION === "resume";
  const selection = { provider: "fixture-local", model: "fixture" };
  const options = {
    agentOptions: selection,
    setup: agentCtx => {
      installModelSelection(agentCtx, { current: selection, assembled: undefined });
      agentCtx.systemPrompt.section({ name: "fixture-context", order: 5, text: "fixture-context-v1" });
    }
  };
  ctx.on("session/event", (session, event) => {
    if (session.id === sessionId) record({ sessionId, seq: event.seq, type: event.type });
  });
  const { agent } = resume
    ? await ctx.agents.resume({ ...options, resumeSessionId: sessionId })
    : await ctx.agents.create({ ...options, sessionId, meta: { cwd: process.cwd() } });
  await agent.whenIdle();
  if (resume) {
    assert.ok(agent.session.events.some(e => e.type === "tool/result" && JSON.stringify(e.data).includes(process.env.PROBE_NONCE)));
  }
  const previousEndSeq = agent.session.events.findLast(e => e.type === "turn/end")?.seq ?? -1;
  agent.followup(createUserMessage({
    content: [{ type: "text", text: resume ? "Recall the fixture" : "Read fixture.txt" }],
    source: { kind: "user" }
  }));
  await agent.whenIdle();
  await ctx.sessions.flush(agent.session);
  const events = agent.session.events;
  const end = events.findLast(e => e.type === "turn/end");
  assert.ok(end && end.seq > previousEndSeq, "Expected a newly completed turn in this process");
  assert.equal(end?.data.reason.kind, "completed", JSON.stringify(end?.data));
  const result = events.find(e => e.type === "tool/result");
  assert.ok(JSON.stringify(result?.data).includes(process.env.PROBE_NONCE), "Expected the nonce from the tool");
  assert.ok(events.some(e => e.seq > previousEndSeq && e.type === "assistant/message" && e.data.usage?.inputTokens === 7));
  record({ result: resume ? "resumed" : "created", sessionId, toolResultSeq: result.seq, lastSeq: end.seq });
}

export function apply(ctx) {
  ctx.llm.registerAdapter(["fixture-local"], new FixtureAdapter());
  const exit = ctx.get("appExit");
  drive(ctx).then(() => exit(0), e => { process.stderr.write(String(e.stack) + "\n"); exit(1); });
}

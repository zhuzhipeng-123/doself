import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { serveReading } from '../../dist/src/adapters/http/reading/server.js';
import { createReadingApp } from '../../dist/src/bootstrap/reading.js';

assert.equal(process.platform, 'linux', 'Use a Linux filesystem, such as Ubuntu under WSL.');
assert.ok(process.argv[2], 'Pass the isolated Node package directory containing OpenClaw and the Tencent plugin.');
const modules = resolve(process.argv[2]);
const gateway = join(modules, 'openclaw/openclaw.mjs');
const tencent = join(modules, '@tencent-weixin/openclaw-weixin');
const root = fileURLToPath(new URL('../../', import.meta.url));
const folder = await mkdtemp(join(tmpdir(), 'doself-weixin-loopback-'));
const state = join(folder, 'state');
const config = join(folder, 'openclaw.json');
const gatewayPlugin = join(folder, 'bridge');
await mkdir(gatewayPlugin, { mode: 0o700 });
for (const name of ['index.mjs', 'package.json', 'openclaw.plugin.json']) {
  const destination = join(gatewayPlugin, name);
  await copyFile(join(root, 'src/adapters/channels/weixin/gateway', name), destination);
  await chmod(destination, 0o600);
}
const account = 'doself-fixture-account';
const peer = 'audit@im.wechat';
const profile = basename(folder);
const bridgeKey = randomUUID() + randomUUID();
const gatewayKey = randomUUID() + randomUUID();

const inbound = [];
const outgoing = [];
function enqueue(id, text) {
  inbound.push({ seq: Number(id.slice(-4)), message_id: id, from_user_id: peer, to_user_id: account, create_time_ms: Date.now(),
    message_type: 1, message_state: 2, context_token: 'loopback-fixture',
    item_list: [{ type: 1, text_item: { text } }] });
}
const provider = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const endpoint = request.url?.split('/').pop();
  let body = { ret: 0 };
  if (endpoint === 'getupdates') {
    for (let attempt = 0; !inbound.length && attempt < 10; attempt++) await delay(100);
    body = { ret: 0, msgs: inbound.splice(0, 1), get_updates_buf: 'fixture-cursor' };
  } else if (endpoint === 'sendmessage') {
    const { msg } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    outgoing.push(msg.to_user_id);
    body.message_id = String(90 + outgoing.length);
  } else if (endpoint === 'getconfig') {
    body.typing_ticket = 'fixture-typing';
  } else if (!['notifystart', 'notifystop', 'sendtyping'].includes(endpoint)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
});

async function listening(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
const close = server => new Promise(ready => server.close(ready));
async function waitFor(find) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (child.exitCode !== null) throw new Error('Gateway stopped before the expected response.');
    const value = find();
    if (value) return value;
    await delay(200);
  }
  throw new Error('Timed out waiting for the Gateway fixture.');
}

const fixturePort = await listening(provider);
const slot = createServer();
const port = await listening(slot);
await close(slot);
await mkdir(join(state, 'openclaw-weixin/accounts'), { recursive: true, mode: 0o700 });
await writeFile(join(state, 'openclaw-weixin/accounts.json'), JSON.stringify([account]));
await writeFile(join(state, 'openclaw-weixin/accounts', account + '.json'),
  JSON.stringify({ token: 'loopback-fixture', userId: peer, baseUrl: `http://127.0.0.1:${fixturePort}` }));
await writeFile(config, JSON.stringify({
  gateway: { mode: 'local', bind: 'loopback', port, auth: { mode: 'token', token: gatewayKey }, controlUi: { enabled: false } },
  agents: { defaults: { workspace: join(folder, 'workspace') } },
  models: { catalogRefresh: { enabled: false } }, update: { checkOnStart: false },
  session: { dmScope: 'per-account-channel-peer' }, channels: { 'openclaw-weixin': { enabled: true } },
  plugins: { slots: { memory: 'none' }, allow: ['doself-weixin-bridge', 'openclaw-weixin'],
    load: { paths: [gatewayPlugin, tencent] },
    entries: { 'doself-weixin-bridge': { enabled: true }, 'openclaw-weixin': { enabled: true } } },
}));

const app = await createReadingApp({ filename: join(folder, 'doself.sqlite'), lockDigest: 'gateway-loopback' });
const server = await serveReading(app, { port: 0, webRoot: join(root, 'dist/web'), channelKeys: { weixin: bridgeKey } });
const child = spawn(process.execPath, [gateway, '--profile', profile, 'gateway', 'run'], {
  cwd: folder, stdio: ['ignore', 'pipe', 'pipe'],
  env: { PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ''), OPENCLAW_HOME: folder,
    OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: config, OPENCLAW_SKIP_CRON: '1', OPENCLAW_NO_RESPAWN: '1',
    DOSELF_BUILD_ROOT: join(root, 'dist'), DOSELF_WEIXIN_SPOOL: folder, DOSELF_OPENCLAW_ENTRY: gateway, DOSELF_WEIXIN_PACKAGE: tencent,
    DOSELF_WEIXIN_PROFILE: profile, DOSELF_WEIXIN_ACCOUNT: account, DOSELF_WEIXIN_PEER: peer,
    DOSELF_WEIXIN_BRIDGE_KEY: bridgeKey, DOSELF_PORT: String(server.address().port) },
});
const stopped = once(child, 'close');
let log = '';
for (const output of [child.stdout, child.stderr]) {
  output.setEncoding('utf8').on('data', chunk => { if (log.length < 65_536) log += chunk; });
}
app.start();
try {
  await waitFor(() => app.channels.status().runtimes.some(item => item.channel === 'weixin' && item.state === 'ready'));
  enqueue('18446744073709550001', '演示');
  const interaction = await waitFor(() => app.interactions().find(item => item.state === 'open'));
  const answer = `回复 ${interaction.id} 继续`;
  enqueue('18446744073709550002', answer);
  enqueue('18446744073709550002', answer);
  await waitFor(() => {
    const deliveries = app.channels.status().deliveries;
    return deliveries.length === 2 && deliveries.every(item => !['pending', 'sending'].includes(item.state));
  });
  const evidence = app.evidence(interaction.runId);
  assert.equal(evidence.run.state, 'succeeded');
  assert.equal(evidence.run.modelCalls, 0);
  assert.equal(evidence.events.filter(event => event.type === 'interaction.answered').length, 1);
  assert.deepEqual(outgoing, [peer, peer]);
  assert.ok(app.channels.status().deliveries.every(item => item.state === 'unknown' && item.clientRef && !item.receipt));
  console.log(JSON.stringify({ runId: interaction.runId, replies: outgoing.length, modelCalls: 0,
    deliveryEvidence: 'client-reference-only', directory: folder }));
} finally {
  if (child.exitCode === null) child.kill();
  const force = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 5000);
  await stopped;
  clearTimeout(force);
  await writeFile(join(folder, 'gateway.log'), log.replaceAll(bridgeKey, '[redacted]').replaceAll(gatewayKey, '[redacted]'));
  await close(server);
  await app.close();
  provider.closeAllConnections();
  await close(provider);
}

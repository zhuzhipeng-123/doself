import { execFile } from 'node:child_process';
import { closeSync, fsyncSync, openSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const load = createRequire(import.meta.url);
const hostVersion = '2026.8.1';
const channelVersion = '3.0.0-beta-1';
const required = name => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};

function pinned(file, name, version) {
  const value = JSON.parse(readFileSync(file, 'utf8'));
  if (value.name !== name || value.version !== version) throw new Error(`DoSelf requires ${name}@${version}`);
}

function canSyncStateDirectory(directory) {
  let fd;
  try {
    fd = openSync(directory, 'r');
    fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export default {
  id: 'doself-weixin-bridge',
  register(api) {
    const compiled = required('DOSELF_BUILD_ROOT');
    const spoolFolder = required('DOSELF_WEIXIN_SPOOL');
    const spoolFile = process.env.DOSELF_WEIXIN_SPOOL_FILE ?? join(spoolFolder, 'bridge.sqlite');
    const openclaw = required('DOSELF_OPENCLAW_ENTRY');
    const tencentPackage = required('DOSELF_WEIXIN_PACKAGE');
    const profile = required('DOSELF_WEIXIN_PROFILE');
    const stateDirectory = required('OPENCLAW_STATE_DIR');
    const configPath = required('OPENCLAW_CONFIG_PATH');
    const gateway = api.config.gateway;
    if (gateway?.mode !== 'local' || (gateway.bind ?? 'loopback') !== 'loopback') {
      throw new Error('DoSelf Weixin requires a loopback Gateway');
    }
    for (const path of [compiled, spoolFolder, spoolFile, openclaw, tencentPackage, stateDirectory, configPath]) {
      if (!isAbsolute(path)) throw new Error('DoSelf Weixin requires dedicated absolute paths');
    }
    pinned(join(dirname(openclaw), 'package.json'), 'openclaw', hostVersion);
    pinned(join(tencentPackage, 'package.json'), '@tencent-weixin/openclaw-weixin', channelVersion);
    const bindings = { accountId: required('DOSELF_WEIXIN_ACCOUNT'), peerId: required('DOSELF_WEIXIN_PEER'), principal: 'local' };
    const tool = path => load(join(compiled, 'src/adapters/channels', path));
    const { localChannelBridge } = tool('bridge-client.js');
    const { openChannelSpool } = tool('spool.js');
    const { matchesWeixinDirect, weixinCommand, weixinRoute, stableWeixinMessageId } = tool('weixin/inbound.js');
    const { weixinSettlement } = tool('weixin/outbound.js');
    const route = weixinRoute(bindings);
    const bridge = localChannelBridge('weixin', `http://127.0.0.1:${process.env.DOSELF_PORT ?? 4786}`, required('DOSELF_WEIXIN_BRIDGE_KEY'));
    // The pinned Tencent plugin syncs the parent directory before dispatching an inbound message.
    const storageReady = canSyncStateDirectory(stateDirectory);
    let spool;
    let stop;
    let worker;
    let enabled = storageReady;
    let lastInboundAt;
    let problem = storageReady ? undefined : 'unsupported-runtime';
    let authRequired = false;

    api.on('before_dispatch', (event, context) => {
      const channel = context.channelId ?? event.channel;
      if (channel !== 'openclaw-weixin') return;
      const source = { ...event, channel, accountId: context.accountId, conversationId: context.conversationId,
        senderId: event.senderId ?? context.senderId };
      if (!enabled || !matchesWeixinDirect(source, bindings)) return { handled: true };
      const id = event.messageId ?? context.messageId;
      if (!stableWeixinMessageId(id)) {
        problem = 'missing-id';
        return { handled: true };
      }
      const message = weixinCommand({ ...source, messageId: id,
        replyToId: event.replyToIdFull ?? context.replyToIdFull ?? event.replyToId ?? context.replyToId }, bindings);
      if (!message) return { handled: true };
      try {
        if (!spool) throw new Error('Spool not active');
        spool.saveInbound(message);
        lastInboundAt = new Date().toISOString();
        problem = undefined;
        authRequired = false;
        return { handled: true };
      } catch {
        problem = 'spool-unavailable';
        return { handled: true, text: 'DoSelf 暂未保存这条消息，请稍后重试。' };
      }
    });

    const status = () => ({ route, state: authRequired ? 'auth-required' : problem ? 'degraded' : 'ready',
      reason: problem, lastInboundAt, runtimeVersion: hostVersion, adapterVersion: channelVersion });

    async function send(id, payload) {
      if (payload.route.channel !== route.channel || payload.route.conversation !== route.conversation ||
          payload.route.account !== route.account || payload.route.principal !== route.principal) return { state: 'failed', reason: 'forbidden' };
      if (authRequired) return { state: 'failed', reason: 'auth' };
      if (payload.deliveryClass === 'proactive') return { state: 'failed', reason: 'unsupported' };
      const env = Object.fromEntries(['PATH', 'SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'TEMP', 'TMP',
        'OPENCLAW_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_NO_RESPAWN']
        .flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
      const params = JSON.stringify({ channel: 'openclaw-weixin', accountId: bindings.accountId, to: bindings.peerId,
        message: payload.text, idempotencyKey: id });
      let stdout;
      try {
        ({ stdout } = await exec(process.execPath, [openclaw, '--profile', profile, 'gateway', 'call', 'send',
          '--params', params, '--timeout', '20000', '--json'],
        { env, timeout: 30_000, maxBuffer: 128 * 1024, windowsHide: true, signal: stop.signal }));
      } catch (failure) {
        stdout = failure.stdout;
        if (!stdout) return { state: 'unknown', reason: failure.killed || stop.signal.aborted ? 'timeout' : 'transport' };
      }
      try {
        const result = weixinSettlement(JSON.parse(stdout), route, Date.now());
        if (result.reason === 'auth') authRequired = true;
        return result;
      } catch { return { state: 'unknown', reason: 'transport' }; }
    }

    api.registerService({ id: 'doself-weixin-bridge', start() {
      if (worker) return;
      const loaded = openChannelSpool(spoolFile);
      if (!loaded.own(bridge.sessionRef, Date.now())) {
        loaded.close();
        throw new Error('DoSelf Weixin bridge already owns its spool');
      }
      spool = loaded;
      stop = new AbortController();
      const loops = [bridge.supervise(status, spool, stop.signal, value => { enabled = storageReady && value; }), bridge.forwardPending(spool, stop.signal),
        bridge.sendPending(route.account, send, stop.signal, spool)];
      worker = Promise.all(loops).catch(() => { problem = 'loopback-unavailable'; }).finally(async () => {
        stop.abort();
        await Promise.allSettled(loops);
        enabled = false;
        spool.close();
        spool = undefined;
        worker = undefined;
      });
    }, async stop() {
      stop?.abort();
      await worker;
    } });
  },
};

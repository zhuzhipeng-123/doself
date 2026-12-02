import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChannelCommand, ChannelInbound, ChannelName, ChannelRoute, ChannelRuntime } from '../../contracts/channel.js';
import { DomainError } from '../../contracts/index.js';

export function sqliteChannels(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS doself_channel_commands (
      id TEXT PRIMARY KEY, state TEXT NOT NULL, run_id TEXT REFERENCES runs(id), received_at TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS doself_channel_events (
      channel TEXT NOT NULL, account TEXT NOT NULL, event_ref TEXT NOT NULL,
      command_id TEXT NOT NULL REFERENCES doself_channel_commands(id), PRIMARY KEY(channel, account, event_ref)
    );
    CREATE TABLE IF NOT EXISTS doself_channel_replays (
      command_id TEXT PRIMARY KEY REFERENCES doself_channel_commands(id), replays INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS doself_channel_settings (channel TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS doself_channel_runtimes (
      channel TEXT NOT NULL, account TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(channel,account)
    );
    CREATE INDEX IF NOT EXISTS doself_channel_command_run ON doself_channel_commands(run_id, received_at);
  `));
  function decode(row: Record<string, unknown> | undefined): ChannelCommand | undefined {
    return row ? JSON.parse(String(row.body)) as ChannelCommand : undefined;
  }
  type RuntimeState = ChannelRuntime & { lastSeenAt: string; leaseUntil: number };
  const runtimeFrom = (row: Record<string, unknown> | undefined): RuntimeState | undefined =>
    row ? JSON.parse(String(row.body)) as RuntimeState : undefined;
  const runtime = (channel: string, account: string) => runtimeFrom(db.prepare('SELECT body FROM doself_channel_runtimes WHERE channel=? AND account=?')
    .get(channel, account));
  const enabled = (channel: string) => db.prepare('SELECT enabled FROM doself_channel_settings WHERE channel=?').get(channel)?.enabled !== 0;
  return {
    enabled,
    setEnabled(channel: ChannelName, state: boolean) {
      transaction(() => db.prepare(`INSERT INTO doself_channel_settings VALUES (?,?) ON CONFLICT(channel) DO UPDATE SET enabled=excluded.enabled`)
        .run(channel, Number(state)));
      return { enabled: state };
    },
    reportRuntime(report: ChannelRuntime, now: number) {
      return transaction(() => {
        const { channel, account, conversation, principal } = report.route;
        const active = runtime(channel, account);
        const on = enabled(channel);
        if (active && active.leaseUntil > now && (active.sessionRef !== report.sessionRef ||
            active.route.conversation !== conversation || active.route.principal !== principal)) {
          throw new DomainError('CONFLICT', '已有同账户的渠道实例在运行');
        }
        const leaseUntil = on && report.state !== 'stopped' ? now + 18_000 : now;
        const value: RuntimeState = { ...report, state: on ? report.state : 'stopped', lastSeenAt: new Date(now).toISOString(), leaseUntil,
          lastInboundAt: report.lastInboundAt ?? active?.lastInboundAt, ...(!on && { reason: 'disabled' }) };
        db.prepare(`INSERT INTO doself_channel_runtimes VALUES (?,?,?) ON CONFLICT(channel,account) DO UPDATE SET body=excluded.body`)
          .run(channel, account, JSON.stringify(value));
        return { enabled: on, leaseUntil: new Date(leaseUntil).toISOString() };
      });
    },
    requireRuntime(channel: ChannelName, account: string, sessionRef: string, now: number, conversation?: string, principal?: string) {
      const active = runtime(channel, account);
      if (!active || active.sessionRef !== sessionRef || active.leaseUntil <= now ||
          (conversation && active.route.conversation !== conversation) || (principal && active.route.principal !== principal)) {
        throw new DomainError('DENIED', '渠道实例未绑定或已失效');
      }
      return active;
    },
    runtimes(now: number) {
      const known = db.prepare('SELECT body FROM doself_channel_runtimes ORDER BY channel, account').all();
      const manual = db.prepare('SELECT channel FROM doself_channel_settings ORDER BY channel').all().map(row => String(row.channel));
      const seen = new Set<string>();
      const current = known.map(row => {
        const { route, sessionRef: _, leaseUntil, state, ...fields } = runtimeFrom(row)!;
        const on = enabled(route.channel);
        seen.add(route.channel);
        return { ...fields, channel: route.channel, state: on && leaseUntil <= now && state !== 'stopped' ? 'offline' as const : state, enabled: on };
      });
      return [...current, ...[...new Set(['feishu', 'weixin', ...manual])].filter(channel => !seen.has(channel))
        .map(channel => ({ channel, enabled: enabled(channel), state: 'offline' as const }))];
    },
    receive(inbound: ChannelInbound, at: string) {
      const id = createHash('sha256').update(JSON.stringify([inbound.channel, inbound.account, inbound.messageRef])).digest('hex');
      return transaction(() => {
        const event = db.prepare('SELECT command_id FROM doself_channel_events WHERE channel=? AND account=? AND event_ref=?')
          .get(inbound.channel, inbound.account, inbound.eventRef);
        if (event && event.command_id !== id) throw new DomainError('CONFLICT', 'Conflicting channel event');
        const old = decode(db.prepare('SELECT body FROM doself_channel_commands WHERE id=?').get(id));
        if (old && (old.inbound.conversation !== inbound.conversation || old.inbound.principal !== inbound.principal ||
            old.inbound.text !== inbound.text || old.inbound.replyTo !== inbound.replyTo)) {
          throw new DomainError('CONFLICT', 'Conflicting channel message');
        }
        if (!old) {
          const command: ChannelCommand = { id, inbound, state: 'pending', receivedAt: at };
          db.prepare('INSERT INTO doself_channel_commands VALUES (?,?,NULL,?,?)')
            .run(id, command.state, at, JSON.stringify(command));
        }
        if (!event) db.prepare('INSERT INTO doself_channel_events VALUES (?,?,?,?)').run(inbound.channel, inbound.account, inbound.eventRef, id);
        if (old) db.prepare(`INSERT INTO doself_channel_replays VALUES (?,1) ON CONFLICT(command_id) DO UPDATE SET replays=replays+1`).run(id);
        return { id, duplicate: Boolean(old) };
      });
    },
    pending() {
      return db.prepare("SELECT body FROM doself_channel_commands WHERE state='pending' ORDER BY received_at,rowid LIMIT 30")
        .all().map(row => decode(row)!);
    },
    finish(command: ChannelCommand) {
      return transaction(() => db.prepare("UPDATE doself_channel_commands SET state=?,run_id=?,body=? WHERE id=? AND state='pending'")
        .run(command.state, command.runId ?? null, JSON.stringify(command), command.id).changes !== 0);
    },
    route(runId: string): ChannelRoute | undefined {
      const value = decode(db.prepare('SELECT body FROM doself_channel_commands WHERE run_id=? ORDER BY received_at,rowid LIMIT 1').get(runId));
      if (!value) return undefined;
      const { channel, account, conversation, principal } = value.inbound;
      return { channel, account, conversation, principal };
    },
    latestRoute(channel: ChannelName, principal: string): ChannelRoute | undefined {
      const rows = db.prepare("SELECT body FROM doself_channel_commands WHERE state='handled' ORDER BY received_at DESC,rowid DESC LIMIT 100").all();
      const item = rows.map(row => decode(row)?.inbound).find(value => value?.channel === channel && value.principal === principal);
      return item && { channel, principal, account: item.account, conversation: item.conversation };
    },
    recent() {
      return db.prepare(`SELECT c.body, (SELECT count(*) FROM doself_channel_events WHERE command_id=c.id) AS distinctEvents,
        coalesce(r.replays,0) AS replays FROM doself_channel_commands AS c LEFT JOIN doself_channel_replays AS r ON r.command_id=c.id
        ORDER BY c.received_at DESC,c.rowid DESC LIMIT 30`).all()
        .map(row => ({ ...decode(row)!, distinctEvents: Number(row.distinctEvents), replays: Number(row.replays) }));
    },
  };
}

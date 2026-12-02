import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChannelInbound, ChannelSettlementRequest } from '../../contracts/channel.js';

type WaitingSettlement = { id: string; deliveryId: string; request: ChannelSettlementRequest };

export function openChannelSpool(filename: string) {
  if (!isAbsolute(filename)) throw new Error('Channel spool requires an absolute path');
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename);
  try {
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=750;
      CREATE TABLE IF NOT EXISTS bridge_ingress (id TEXT PRIMARY KEY, body TEXT NOT NULL, rejected INTEGER);
      CREATE TABLE IF NOT EXISTS bridge_settlements (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bridge_owner (slot INTEGER PRIMARY KEY, owner TEXT NOT NULL, lease_until INTEGER NOT NULL);`);
  } catch (error) { db.close(); throw error; }

  function save(table: 'bridge_ingress' | 'bridge_settlements', id: string, body: string) {
    const inbound = table === 'bridge_ingress';
    db.exec('BEGIN IMMEDIATE');
    try {
      const old = db.prepare(`SELECT body${inbound ? ',rejected' : ''} FROM ${table} WHERE id=?`).get(id);
      if (old && !old.rejected && old.body !== body) throw new Error('Channel spool identity conflict');
      if (!old) {
        const count = db.prepare(`SELECT count(*) AS n FROM ${table}${inbound ? ' WHERE rejected IS NULL' : ''}`).get();
        if (Number(count?.n) >= 512) throw new Error('Channel spool is full');
        db.prepare(`INSERT INTO ${table}(id,body) VALUES (?,?)`).run(id, body);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  return {
    own(owner: string, now: number) {
      return db.prepare(`INSERT INTO bridge_owner VALUES(1,?,?) ON CONFLICT(slot)
        DO UPDATE SET owner=excluded.owner, lease_until=excluded.lease_until
        WHERE owner=excluded.owner OR lease_until<=?`).run(owner, now + 15_000, now).changes === 1;
    },
    release(owner: string) { db.prepare('DELETE FROM bridge_owner WHERE slot=1 AND owner=?').run(owner); },
    counts() {
      const row = db.prepare('SELECT count(*) FILTER (WHERE rejected IS NULL) AS pending, count(rejected) AS rejected FROM bridge_ingress').get();
      return { pendingIngress: Number(row?.pending ?? 0), rejectedIngress: Number(row?.rejected ?? 0) };
    },
    saveInbound(value: ChannelInbound) { save('bridge_ingress', value.eventRef, JSON.stringify(value)); },
    inbound() {
      return db.prepare('SELECT body FROM bridge_ingress WHERE rejected IS NULL ORDER BY rowid LIMIT 20').all()
        .map(row => JSON.parse(String(row.body)) as ChannelInbound);
    },
    finishInbound(id: string, rejected?: number) {
      if (rejected) db.prepare("UPDATE bridge_ingress SET rejected=?,body='{}' WHERE id=?").run(rejected, id);
      else db.prepare('DELETE FROM bridge_ingress WHERE id=?').run(id);
    },
    saveSettlement(deliveryId: string, request: ChannelSettlementRequest) {
      const id = `${deliveryId}:${request.claimRef}`;
      const entry: WaitingSettlement = { id, deliveryId, request };
      save('bridge_settlements', id, JSON.stringify(entry));
      return entry;
    },
    settlements() {
      return db.prepare('SELECT body FROM bridge_settlements ORDER BY rowid LIMIT 20').all()
        .map(row => JSON.parse(String(row.body)) as WaitingSettlement);
    },
    finishSettlement(id: string) { db.prepare('DELETE FROM bridge_settlements WHERE id=?').run(id); },
    close() { db.close(); },
  };
}

export type ChannelSpool = ReturnType<typeof openChannelSpool>;

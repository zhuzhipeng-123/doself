import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const databaseName = 'doself.sqlite';
const manifestName = 'manifest.json';
const checksum = { sha256: z.string().regex(/^[0-9a-f]{64}$/), bytes: z.number().int().positive() };
const details = { createdAt: z.iso.datetime(), database: z.literal(databaseName), ...checksum,
  sqliteVersion: z.string(), schemaVersion: z.number().int().nonnegative() };
const spoolName = z.enum(['feishu-spool.sqlite', 'weixin-spool.sqlite']);
const spoolFingerprint = z.strictObject({ name: spoolName, capturedAt: z.iso.datetime(), ...checksum });
const archiveManifest = z.discriminatedUnion('version', [z.strictObject({ version: z.literal(1), ...details }),
  z.strictObject({ version: z.literal(2), ...details, spools: z.array(spoolFingerprint).max(2),
    pendingDeliveries: z.number().int().nonnegative(), uncertainEffects: z.number().int().nonnegative(),
    nativeSessions: z.number().int().nonnegative() }),
]).refine(value => value.version === 1 || new Set(value.spools.map(item => item.name)).size === value.spools.length,
  'Conflicting spool entries');

type Spool = { name: z.infer<typeof spoolName>; source: string };
const timestamp = () => new Date().toISOString();

async function regular(path: string) {
  const details = await lstat(path);
  if (!details.isFile() || details.isSymbolicLink()) throw new Error('Expected a regular archive file');
  return details;
}

async function fingerprint(path: string) {
  const file = await regular(path);
  const hash = createHash('sha256');
  for await (const block of createReadStream(path)) hash.update(block);
  return { bytes: file.size, sha256: hash.digest('hex') };
}

function checkedDb(path: string, snapshot: 'main' | 'spool') {
  const db = new DatabaseSync(path, { readOnly: true, enableForeignKeyConstraints: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all();
    const foreignKeyErrors = db.prepare('PRAGMA foreign_key_check').all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok' || foreignKeyErrors.length) {
      throw new Error('SQLite archive failed integrity or foreign key checks');
    }
    const has = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
    const count = (query: string) => Number(db.prepare(query).get()?.count ?? 0);
    if (snapshot === 'spool' && (!has('bridge_ingress') || !has('bridge_settlements'))) throw new Error('Invalid DoSelf channel spool');
    if (snapshot === 'main' && (!has('runs') || !has('tasks') || !has('outbox'))) throw new Error('Invalid DoSelf database');
    return { sqliteVersion: String(db.prepare('SELECT sqlite_version() AS value').get()?.value),
      schemaVersion: Number(db.prepare('PRAGMA user_version').get()?.user_version),
      pendingDeliveries: snapshot === 'main' ? count("SELECT count(*) AS count FROM outbox WHERE state IN ('pending','sending')") : 0,
      uncertainEffects: snapshot === 'main' ? count("SELECT count(*) AS count FROM runs WHERE json_extract(body,'$.pendingEffect') IS NOT NULL") : 0,
      nativeSessions: (has('doself_native_studio_sessions') ? count('SELECT count(*) AS count FROM doself_native_studio_sessions') : 0) +
        (has('doself_native_studio_automation_sessions') ? count('SELECT count(*) AS count FROM doself_native_studio_automation_sessions') : 0) };
  } finally { db.close(); }
}

async function cloneDatabase(source: string, target: string) {
  await regular(source);
  const db = new DatabaseSync(source, { readOnly: true, enableForeignKeyConstraints: true });
  try { await backup(db, target); }
  finally { db.close(); }
}

async function newArchive<T>(destination: string, work: (folder: string, created: Set<string>) => Promise<T>): Promise<T> {
  const chosen = resolve(destination);
  const parent = await realpath(dirname(chosen));
  await mkdir(chosen, { mode: 0o700 });
  const folder = await realpath(chosen);
  if (dirname(folder) !== parent) throw new Error('Archive destination must be a new local directory');
  const created = new Set<string>();
  try { return await work(folder, created); }
  catch (error) {
    // Only remove files this command created inside the exclusively created directory.
    if (await realpath(chosen).catch(() => '') === folder) {
      await Promise.allSettled([...created].map(name => rm(join(folder, name), { force: true })));
      await rmdir(folder).catch(() => undefined);
    }
    throw error;
  }
}

async function verify(path: string, expected: z.infer<typeof spoolFingerprint> | { sha256: string; bytes: number }, name: string) {
  const current = await fingerprint(path);
  if (current.sha256 !== expected.sha256 || current.bytes !== expected.bytes) throw new Error(`Archive hash mismatch: ${name}`);
}

export async function backupDatabase(sourceFile: string, destination: string, spools: readonly Spool[] = []) {
  if (new Set(spools.map(item => spoolName.parse(item.name))).size !== spools.length) throw new Error('Duplicate channel spool');
  const source = resolve(sourceFile);
  const candidates = spools.map(item => ({ ...item, source: resolve(item.source) }));
  return newArchive(destination, async (folder, created) => {
    const snapshot = join(folder, databaseName);
    created.add(databaseName);
    await cloneDatabase(source, snapshot);
    const main = checkedDb(snapshot, 'main');
    const capturedAt = timestamp();
    const archived = [];
    for (const spool of candidates) {
      const output = join(folder, spool.name);
      created.add(spool.name);
      await cloneDatabase(spool.source, output);
      const copy = new DatabaseSync(output);
      try {
        const owner = copy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='bridge_owner'").get();
        if (owner) copy.exec('DELETE FROM bridge_owner');
      } finally { copy.close(); }
      checkedDb(output, 'spool');
      archived.push({ name: spool.name, capturedAt: timestamp(), ...await fingerprint(output) });
    }
    const meta = archiveManifest.parse({ version: 2, createdAt: capturedAt, database: databaseName,
      ...await fingerprint(snapshot), ...main, spools: archived });
    created.add(manifestName);
    await writeFile(join(folder, manifestName), JSON.stringify(meta, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return { archive: folder, ...meta };
  });
}

export async function restoreDatabase(sourceDirectory: string, destination: string) {
  const source = await realpath(resolve(sourceDirectory));
  const manifest = join(source, manifestName);
  if ((await regular(manifest)).size > 8192) throw new Error('Archive manifest is too large');
  const meta = archiveManifest.parse(JSON.parse(await readFile(manifest, 'utf8')));
  const items = [{ name: meta.database, bytes: meta.bytes, sha256: meta.sha256 }, ...(meta.version === 2 ? meta.spools : [])];
  for (const item of items) await verify(join(source, item.name), item, item.name);
  return newArchive(destination, async (folder, created) => {
    for (const item of items) {
      const restored = join(folder, item.name);
      created.add(item.name);
      await copyFile(join(source, item.name), restored, constants.COPYFILE_EXCL);
      await verify(restored, item, item.name);
      const state = checkedDb(restored, item.name === databaseName ? 'main' : 'spool');
      if (item.name === databaseName && state.schemaVersion !== meta.schemaVersion) throw new Error('Restored schema version mismatch');
    }
    created.add(manifestName);
    await writeFile(join(folder, manifestName), JSON.stringify(meta, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return { restored: join(folder, databaseName), ...meta };
  });
}

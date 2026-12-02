import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runBoundedProcess } from '../../src/adapters/process/bounded.js';

it('T04-C04 cancels a process and its child on Windows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'DoSelf 测试 '));
  const script = join(root, 'process.cjs');
  const ids = join(root, 'tree.json');
  const signal = new AbortController();
  try {
    await writeFile(script, `
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 999)'], { windowsHide: true });
      writeFileSync(${JSON.stringify(ids)}, JSON.stringify([process.pid, child.pid]));
      setInterval(() => {}, 999);`);
    const result = runBoundedProcess(process.execPath, [script], { cwd: root, signal: signal.signal,
      timeoutMs: 4_000, maxBytes: 32_768 }).catch(error => error);
    await expect.poll(async () => { try { return (await readFile(ids, 'utf8')).length; } catch { return 0; } })
      .toBeGreaterThan(0);
    const processes = JSON.parse(await readFile(ids, 'utf8')) as number[];
    signal.abort();
    expect(await result).toMatchObject({ code: 'DENIED' });
    for (const pid of processes) {
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    }
  } finally {
    signal.abort();
    await rm(root, { recursive: true, force: true });
  }
});

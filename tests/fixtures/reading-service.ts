import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';

export async function service(dir: string, sources?: string, taskModules?: string, evolutionRules?: string) {
  const child = spawn(process.execPath, ['dist/src/bootstrap/start.js'], {
    cwd: process.cwd(),
    env: { ...process.env, DOSELF_PORT: '0', DOSELF_DB: join(dir, 'test.sqlite'), DOSELF_FEEDS_FILE: sources,
      DOSELF_TASK_MODULES_FILE: taskModules, DOSELF_EVOLUTION_RULES_FILE: evolutionRules },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const stopped = once(child, 'close');
  let output = '';
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
  let endpoint: string;
  try {
    endpoint = await new Promise<string>((ready, fail) => {
      const timer = setTimeout(() => fail(new Error(`DoSelf did not listen: ${diagnostics}`)), 10_000);
      child.once('error', error => { clearTimeout(timer); fail(error); });
      child.once('close', code => { clearTimeout(timer); fail(new Error(`DoSelf exited ${code}: ${diagnostics}`)); });
      child.stdout.setEncoding('utf8').on('data', chunk => {
        output += chunk;
        const match = /http:\/\/127\.0\.0\.1:\d+\//.exec(output);
        if (match) {
          clearTimeout(timer);
          ready(new URL('reading', match[0]).href);
        }
      });
    });
  } catch (error) {
    child.kill();
    throw error;
  }
  return { endpoint, async close() { child.kill(); await stopped; } };
}

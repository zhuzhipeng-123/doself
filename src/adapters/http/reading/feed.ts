import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { feedRequestSchema, feedResultSchema } from '../../../contracts/reading.js';
import type { FeedRequest, FeedResult } from '../../../contracts/reading.js';
import { parse } from '../../../contracts/index.js';

export function runFeedCli(input: FeedRequest, root = process.cwd()): Promise<FeedResult> {
  const request = parse(feedRequestSchema, input);
  const args = [resolve(root, 'plugins/reading/feed_cli.py'), `--url=${request.url}`];
  if (request.etag) args.push(`--etag=${request.etag}`);
  if (request.lastModified) args.push(`--last-modified=${request.lastModified}`);
  if (request.originalLinks) args.push('--original-links');
  const variables = ['SystemRoot', 'PATH', 'TEMP', 'TMP', 'LOCALAPPDATA', 'PATHEXT',
    'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'];
  const env = Object.fromEntries(variables.flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
  return new Promise(resolveResult => {
    execFile('python', args, { maxBuffer: 12 * 1024 * 1024, timeout: 15_000, cwd: root, env, windowsHide: true },
      (error, stdout) => {
        const exitCode = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
        try {
          const result = parse(feedResultSchema, JSON.parse(stdout));
          if (result.exitCode === exitCode) {
            resolveResult(result);
            return;
          }
        } catch {
          // The subprocess failed before emitting a valid capability result.
        }
        resolveResult({ status: 'failed', httpStatus: null, hash: null, items: [], exitCode,
          error: error?.killed ? 'CLI_TIMEOUT' : 'CLI_FAILED' });
      });
  });
}

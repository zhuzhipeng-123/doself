import { readFile, writeFile } from 'node:fs/promises';

const [inputPath, outputPath] = process.argv.slice(2);
const job = JSON.parse(await readFile(inputPath, 'utf8'));
const candidate = await import('./candidate.mjs');
if (typeof candidate.default !== 'function') process.exit(3);
const value = await candidate.default(job.input, { phase: job.phase });
const result = JSON.stringify({ version: 1, phase: job.phase, value });
if (Buffer.byteLength(result, 'utf8') > 65_536 || value === undefined) process.exit(4);
await writeFile(outputPath, result, { encoding: 'utf8', flag: 'wx' });

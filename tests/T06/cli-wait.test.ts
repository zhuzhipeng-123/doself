import { expect, it, vi } from 'vitest';
import { runCli } from '../../src/bootstrap/cli.js';

it.each(['waiting_user', 'paused'] as const)('returns evidence as soon as a run is %s', async state => {
  const run = { id: '8d91ff85-4dce-43ec-9ec2-8f529fee1cea', deadline: new Date(Date.now() + 20_000).toISOString() };
  const evidence = { run: { ...run, state }, events: [{ type: 'run.' + state }] };
  const send = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected poll after the run stopped'))
    .mockResolvedValueOnce(Response.json({ run: { ...run, state: 'queued' } }, { status: 202 }))
    .mockResolvedValueOnce(Response.json(evidence));
  vi.stubGlobal('fetch', send);
  try {
    await expect(runCli(['tasks', 'run', 'reading', '--wait'])).resolves.toEqual(evidence);
    expect(send).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});

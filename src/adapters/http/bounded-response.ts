import { DomainError } from '../../contracts/index.js';

export async function readBoundedResponse(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new DomainError('INVALID_INPUT', '缺少 HTTP 响应正文');
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new DomainError('INVALID_INPUT', 'HTTP 响应超出读取上限');
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function providerRetryAt(value: string | null | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const clean = value.trim();
  const next = /^\d+$/.test(clean) ? now + Number(clean) * 1000 : Date.parse(clean);
  return Number.isSafeInteger(next) && next <= 8.64e15 ? Math.max(now + 1000, next) : undefined;
}

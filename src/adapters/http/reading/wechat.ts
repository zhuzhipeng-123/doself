const website = 'https://mp.weixin.qq.com';
const htmlLimit = 512 * 1024;
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const decode = (value: string) => value.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (match, entity: string) => {
  if (!entity.startsWith('#')) return entities[entity] ?? match;
  const code = /^#x/i.test(entity) ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
}).trim();

export function parseWechatArticle(html: string) {
  const id = /\bvar\s+user_name\s*=\s*['"](gh_[\da-z]{6,40})['"]/i.exec(html)?.[1]
    ?? /\buser_name\s*:\s*['"](gh_[\da-z]{6,40})['"]/i.exec(html)?.[1];
  const name = /\bvar\s+nickname\s*=\s*htmlDecode\(\s*"([^"\r\n]{1,240})"/.exec(html)?.[1]
    ?? /\bnick_name\s*:\s*'([^'\r\n]{1,240})'/.exec(html)?.[1];
  const title = /<meta\b[^>]*\bproperty=["']og:title["'][^>]*\bcontent=(["'])([\s\S]*?)\1\s*\/?\s*>/i.exec(html)?.[2];
  const displayName = name && decode(name).slice(0, 100);
  if (!id || !displayName || !title) return undefined;
  return { id: id.toLowerCase(), name: displayName, articleTitle: decode(title).slice(0, 500), verified: true };
}

export async function readWechatArticle(original: string) {
  const url = new URL(original);
  if (url.origin !== website || url.username || url.password || !(url.pathname === '/s' || url.pathname.startsWith('/s/'))) {
    return undefined;
  }
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5500),
      headers: { Accept: 'text/html' } });
    if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) {
      await response.body?.cancel();
      return undefined;
    }
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const decoder = new TextDecoder();
    let seen = 0;
    let html = '';
    try {
      while (seen < htmlLimit) {
        const { done, value } = await reader.read();
        if (done) return parseWechatArticle(html + decoder.decode());
        html += decoder.decode(value.subarray(0, htmlLimit - seen), { stream: true });
        seen += value.byteLength;
      }
      return parseWechatArticle(html + decoder.decode());
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch {
    return undefined;
  }
}

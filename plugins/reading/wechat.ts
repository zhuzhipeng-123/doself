import type { WechatAccount } from '../../src/contracts/reading.js';

export const khazixAccount = {
  id: 'gh_94dba26f8ca0', name: '数字生命卡兹克', aliases: ['卡兹克', 'Khazix'],
  articleUrl: 'https://mp.weixin.qq.com/s/T9_acg247gxzUNL4j5zrCw',
  articleTitle: 'Agent-Autoloop 的开源说明',
  verified: true, imported: false,
};
export const publicWechatDirectory = [
  khazixAccount,
  { id: 'gh_bc02ff24ae0f', name: 'DeepSeek', aliases: ['深度求索'],
    articleUrl: 'https://mp.weixin.qq.com/s/8Y1J1SYx3F6qTCtIlD3pWg',
    articleTitle: 'DeepSeek 昇腾推理代码发布', verified: true, imported: false },
] satisfies (WechatAccount & { aliases: string[] })[];

export function wechatOriginal(raw: string) {
  const url = URL.parse(raw);
  if (!url || url.origin !== 'https://mp.weixin.qq.com' || url.username || url.password) return undefined;
  if (/^\/s\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return url.origin + url.pathname.replace(/\/$/, '');
  if (url.pathname !== '/s') return undefined;
  const { __biz, mid, idx, sn } = Object.fromEntries(url.searchParams);
  if (!__biz || !mid || !idx || !sn || !/^[\w+/=-]{4,80}$/.test(__biz) ||
      !/^\d{1,16}$/.test(mid) || !/^\d{1,4}$/.test(idx) || !/^[\da-f]{32}$/i.test(sn)) return undefined;
  return url.origin + '/s?' + new URLSearchParams({ __biz, mid, idx, sn });
}

export function searchWechatAccounts(imported: WechatAccount[], query: string) {
  const match = query.trim().normalize('NFKC').toLowerCase();
  const accounts = new Map<string, WechatAccount>(publicWechatDirectory.map(account => {
    const { aliases: _aliases, ...summary } = account;
    return [account.id, summary];
  }));
  for (const account of imported) accounts.set(account.id, account);
  return [...accounts.values()].filter(account => {
    const known = publicWechatDirectory.find(item => item.id === account.id);
    return [account.name, account.id, ...(known?.aliases ?? [])].some(value => value.normalize('NFKC').toLowerCase().includes(match));
  }).sort((first, second) => Number(second.imported) - Number(first.imported) || first.name.localeCompare(second.name, 'zh-CN'));
}

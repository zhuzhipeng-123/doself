import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const requiredDshVersion = '0.1.0-rc.6';

export async function inspectDshInstallation() {
  const { APPDATA, DOSELF_DSH_DIR } = process.env;
  const root = DOSELF_DSH_DIR || (APPDATA && join(APPDATA, 'npm/node_modules/@deepseek-ai/dsh'));
  if (!root) return { availability: 'missing' as const };
  const directory = resolve(root);
  try {
    const current: unknown = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')).version;
    const version = typeof current === 'string' && /^[a-zA-Z0-9.+-]{1,80}$/.test(current) ? current : undefined;
    return { availability: version === requiredDshVersion ? 'installed' as const : 'incompatible' as const, version, directory };
  } catch {
    return { availability: 'missing' as const };
  }
}

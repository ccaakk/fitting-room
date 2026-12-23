import type { ProductPlatform } from '../links.ts';
import { parseJdPage } from './jd.ts';
import { parseTaobaoPage } from './taobao.ts';
import type { AdapterResult } from './common.ts';

export type { AdapterResult, AdapterStatus } from './common.ts';
export { parseJdPage } from './jd.ts';
export { parseTaobaoPage } from './taobao.ts';

export function parsePlatformPage(platform: ProductPlatform, html: string, pageUrl: URL): AdapterResult {
  return platform === 'jd' ? parseJdPage(html, pageUrl) : parseTaobaoPage(html, pageUrl);
}

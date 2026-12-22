/** 中转地址和模型名的规范化，命令行与 App 的模型设置共用。 */
export const RELAY_MODEL_MAX_LENGTH = 100;
export const RELAY_API_KEY_MAX_LENGTH = 512;

/** 根地址：去掉尾部斜杠以及误粘的 /v1 及之后任何接口路径。 */
export function normalizeRelayBaseUrl(raw: string, options: { httpsOnly?: boolean } = {}): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('中转地址不能为空');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('中转地址不是合法 URL，例如 https://api.lk888.ai');
  }
  if (options.httpsOnly) {
    if (url.protocol !== 'https:') throw new Error('中转地址只支持 https://');
  } else if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('中转地址只支持 http:// 或 https://');
  }
  if (url.search || url.hash) throw new Error('中转地址不要带查询参数或 #');
  let pathname = url.pathname.replace(/\/+$/, '');
  // /v1 及其后面都是具体接口路径，只保留前面的根路径。
  pathname = pathname.replace(/\/v1(?:\/.*)?$/, '');
  pathname = pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

export function normalizeRelayModel(raw: string): string {
  const model = raw.trim();
  if (!model) throw new Error('模型名不能为空');
  if (model.length > RELAY_MODEL_MAX_LENGTH) {
    throw new Error(`模型名不能超过 ${RELAY_MODEL_MAX_LENGTH} 个字符`);
  }
  if (/\s/.test(model)) throw new Error('模型名不能包含空白字符');
  return model;
}

export function validateRelayApiKey(raw: string): string {
  const key = raw.trim();
  if (key.length > RELAY_API_KEY_MAX_LENGTH) {
    throw new Error(`API Key 不能超过 ${RELAY_API_KEY_MAX_LENGTH} 个字符`);
  }
  return key;
}

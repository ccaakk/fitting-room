/** 商品链接导入的错误：携带稳定错误码、HTTP 状态和前端可用的兜底提示。 */
export class ProductImportError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fallback?: 'manual';
  readonly retryAfter?: number;

  constructor(
    code: string,
    status: number,
    message: string,
    options: { fallback?: 'manual'; retryAfter?: number } = {},
  ) {
    super(message);
    this.name = 'ProductImportError';
    this.status = status;
    this.code = code;
    this.fallback = options.fallback;
    this.retryAfter = options.retryAfter;
  }
}

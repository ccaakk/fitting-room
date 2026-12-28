/** 桌宠接口错误：status 直接映射为 HTTP 状态码，details 合并进 JSON 错误响应。 */
export class PetHttpError extends Error {
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = 'PetHttpError';
    this.status = status;
    this.details = details;
  }
}
import type { RelayConfig } from '../../config.ts';
import { RunBlockedError } from '../../run-service.ts';
import { buildPetRigPlan, type PetRigPlan } from './plan.ts';
import type { PetRigWorkerRequest, PetRigWorkerResponse } from './types.ts';

/** 内部 2.5D 拆层服务地址（deploy/rigfit，纯 CPU，不调用外部 AI）；未配置时 2.5D 生成不可用。 */
export function petRigfitUrl(): string | undefined {
  const raw = process.env.RIGFIT_URL?.trim();
  return raw ? raw.replace(/\/+$/, '') : undefined;
}

export interface PetRigPlanInfo extends PetRigPlan {
  available: boolean;
  reason?: string;
}

/** 列表/详情接口返回的 2.5D 可用性与费用预估。 */
export function petRigPlanInfo(relay: RelayConfig, hasRigfit: boolean = Boolean(petRigfitUrl())): PetRigPlanInfo {
  const plan = buildPetRigPlan(relay);
  if (!hasRigfit) return { ...plan, available: false, reason: '未配置拆层服务（RIGFIT_URL）' };
  if (!relay.apiKey) return { ...plan, available: false, reason: '未配置生图 Key' };
  if (!relay.visionModel?.trim()) return { ...plan, available: false, reason: '未配置视觉模型' };
  return { ...plan, available: true };
}

export function assertPetRigReady(options: { autoFit?: boolean } = {}): void {
  if (options.autoFit !== false && !petRigfitUrl()) {
    throw new RunBlockedError('生成 2.5D 桌宠需要拆层服务：请部署 rigfit 服务并配置 RIGFIT_URL');
  }
}

export interface RigfitClientOptions {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorDetail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed) && typeof parsed.error === 'string') return parsed.error.slice(0, 300);
  } catch {
    // 不是 JSON 时截取原始文本。
  }
  return trimmed.slice(0, 300);
}

/** 探测拆层服务是否在线（可选检查，不参与生成主流程）。 */
export async function rigfitHealth(options: RigfitClientOptions = {}): Promise<boolean> {
  const base = options.url ?? petRigfitUrl();
  if (!base) return false;
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${base}/healthz`, { signal: AbortSignal.timeout(options.timeoutMs ?? 5000) });
    if (!response.ok) return false;
    const data: unknown = await response.json();
    return isRecord(data) && data.ok === true;
  } catch {
    return false;
  }
}

/** 把拆好的 rig 底图 + 几何锚点 + 表情图发给内部 worker，拿回部件贴图与 rig/template。 */
export async function callRigfitAutoFit(
  request: PetRigWorkerRequest,
  options: RigfitClientOptions = {},
): Promise<PetRigWorkerResponse> {
  const base = options.url ?? petRigfitUrl();
  if (!base) {
    throw new RunBlockedError('生成 2.5D 桌宠需要拆层服务：请部署 rigfit 服务并配置 RIGFIT_URL');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 300_000;
  let response: Response;
  try {
    response = await fetchImpl(`${base}/auto-fit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`拆层服务调用失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const detail = errorDetail(await response.text().catch(() => ''));
    throw new Error(`拆层服务返回 ${response.status}${detail ? `：${detail}` : ''}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('拆层服务返回了无法解析的响应');
  }
  if (!isRecord(payload) || payload.v !== 1) throw new Error('拆层服务响应版本不支持');
  return payload as unknown as PetRigWorkerResponse;
}

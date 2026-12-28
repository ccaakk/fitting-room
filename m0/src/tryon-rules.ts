import type { GarmentAttributes } from './garment-attributes.ts';
import { sockCoverageOf } from './sock-profile.ts';
import type { Category } from './types.ts';
import { isCostumeCompanionCategory, isDressCompanionCategory } from './wardrobe.ts';

/** 单品照（内置 + 衣柜 + 上传）合计最多 9 件，不包含姿势人物图、版型蓝图和身份原图。 */
export const MAX_TRYON_GARMENTS = 9;
/** 袜子叠穿最多 2 件（例如连裤丝袜 + 短袜），按筒长自动决定内外层。 */
export const MAX_LAYERED_SOCKS = 2;
/** 连裤袜/连体袜（含 waist 筒长）同时只能穿 1 件，另一件只能是短袜等外层。 */
export const MAX_LAYERED_TIGHTS = 1;

export type TryonRuleCode = 'EMPTY' | 'TOO_MANY' | 'COSTUME' | 'DRESS' | 'WIG' | 'SOCKS';

/** 公开试衣和搭配建议共用的品类规则错误；message 可直接展示给用户。 */
export class TryonRuleError extends Error {
  readonly code: TryonRuleCode;

  constructor(code: TryonRuleCode, message: string) {
    super(message);
    this.name = 'TryonRuleError';
    this.code = code;
  }
}

/**
 * 校验一组单品的品类组合是否可试衣。
 * 规则与页面提示一致：整套造型只能加包/眼镜/假发；连衣裙只能加配饰/鞋；
 * 假发同时只能选 1 件；袜子最多叠穿 2 件且连裤袜只能 1 件；总数 1–9 件。
 */
export function validateTryonCategories(
  categories: Category[],
  socks: Array<{ subcategory?: string; attributes?: GarmentAttributes }> = [],
): void {
  if (categories.length === 0) {
    throw new TryonRuleError('EMPTY', '请至少选择或上传 1 件衣服');
  }
  if (categories.length > MAX_TRYON_GARMENTS) {
    throw new TryonRuleError('TOO_MANY', `最多同时选择 ${MAX_TRYON_GARMENTS} 件衣服`);
  }

  // 整套造型已包含衣服、鞋袜、帽子、首饰、围巾、领带和假发；只能另外搭配包、眼镜和假发。
  const costumeCount = categories.filter((category) => category === 'costume').length;
  const costumeBlockingCount = categories.filter(
    (category) => category !== 'costume' && !isCostumeCompanionCategory(category),
  ).length;
  if (costumeCount > 1 || (costumeCount > 0 && costumeBlockingCount > 0)) {
    throw new TryonRuleError(
      'COSTUME',
      '整套造型只能另外搭配包、眼镜和假发，不能和衣服、鞋袜、帽子、首饰、围巾、领带或另一套整套造型一起选',
    );
  }

  // 假发整顶替换发型，同时只能选 1 件。
  const wigCount = categories.filter((category) => category === 'wigs').length;
  if (wigCount > 1) {
    throw new TryonRuleError('WIG', '假发同时只能选 1 件');
  }

  // 连衣裙可以和配饰（含袜子）、鞋同选，不能和上装/外套/下装/整套搭配或另一件整身衣服一起选。
  const dressCount = categories.filter((category) => category === 'dresses').length;
  const dressBlockingCount = categories.filter((category) => !isDressCompanionCategory(category)).length;
  if (dressCount > 0 && dressBlockingCount > 1) {
    throw new TryonRuleError('DRESS', '连衣裙只能搭配配饰、袜子和鞋，不能和上装、下装或其他整身衣服一起选');
  }

  const sockCount = categories.filter((category) => category === 'socks').length;
  if (sockCount > MAX_LAYERED_SOCKS) {
    throw new TryonRuleError('SOCKS', `袜子最多叠穿 ${MAX_LAYERED_SOCKS} 件`);
  }

  const tightsCount = socks.filter(
    (sock) => sockCoverageOf(sock.subcategory, sock.attributes) === 'tights',
  ).length;
  if (tightsCount > MAX_LAYERED_TIGHTS) {
    throw new TryonRuleError('SOCKS', `连裤袜（连体袜）最多穿 ${MAX_LAYERED_TIGHTS} 件，不能再叠穿另一件`);
  }
}

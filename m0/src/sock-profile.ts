import { defaultSockLengthOf, type GarmentAttributes, type GarmentSockLength } from './garment-attributes.ts';
import type { GarmentImageSpec } from './types.ts';

/** 袜子的穿着覆盖范围：只在脚上 / 覆盖小腿到腿 / 从腰到脚趾的连裤袜。 */
export type SockCoverage = 'foot' | 'leg' | 'tights';

/** 有效筒长：显式属性优先，缺失时按细分缺省推断（上传和识别漏填的袜子也能落到正确分支）。 */
export function effectiveSockLengthOf(
  subcategory: string | undefined,
  attributes?: GarmentAttributes,
): GarmentSockLength | undefined {
  return attributes?.sockLength ?? defaultSockLengthOf(subcategory);
}

/** 按细分和有效筒长判断袜子覆盖范围；连裤袜细分始终按 tights 处理。 */
export function sockCoverageOf(
  subcategory: string | undefined,
  attributes?: GarmentAttributes,
): SockCoverage {
  const length = effectiveSockLengthOf(subcategory, attributes);
  if (subcategory === 'tights' || length === 'waist') return 'tights';
  if (length === 'mid-calf' || length === 'knee' || length === 'over-knee') return 'leg';
  return 'foot';
}

/**
 * 袜子版型属性的补全版：缺 sockLength 时补上细分缺省筒长，让形状指令能说出袜口位置。
 * 非袜子返回 undefined，调用方继续走自己的属性过滤；不修改传入对象。
 */
export function sockShapeAttributesOf(garment: GarmentImageSpec): GarmentAttributes | undefined {
  if (!garment.categories.includes('socks')) return undefined;
  const attributes = garment.garmentAttributes;
  if (attributes?.sockLength) return attributes;
  const length = defaultSockLengthOf(garment.subcategory);
  if (!length) return attributes;
  return { ...attributes, sockLength: length };
}
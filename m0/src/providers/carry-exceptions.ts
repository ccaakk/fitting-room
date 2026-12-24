import type { BagCarryStyle } from '../garment-attributes.ts';
import type { GarmentImageSpec } from '../types.ts';

/**
 * 包包的携带方式是对姿势锁的窄例外：只有这里明确授权的部位可以调整。
 * 把「允许改哪里、包怎么受力、手是什么状态、不能退化成什么」集中成表，
 * 避免单品说明里写一句动作、后面的姿势锁又把它全部锁死。
 */

export interface CarryRule {
  /** 提示词里的英文方式名，同时用于单品说明引用。 */
  title: string;
  /** 只允许调整什么，以及选择哪一侧。 */
  allowedChange: string;
  /** 包由什么支撑、与身体/衣服的接触位置。 */
  placement: string;
  /** 手应该是什么状态。 */
  handPosition: string;
  /** 不能退化成哪些相近动作。 */
  notAcceptable: string;
}

export const BAG_CARRY_RULES: Record<BagCarryStyle, CarryRule> = {
  shoulder: {
    title: 'SHOULDER CARRY',
    allowedChange:
      'The only permitted change is a small adjustment of one shoulder and its arm, choosing the side that requires the least departure from Image 1.',
    placement:
      'The bag\'s strap rests on top of the clothing over that shoulder, with the bag hanging below the armpit at the side. The shoulder supports the bag.',
    handPosition:
      'That hand stays relaxed and does not hold, touch or steady the bag or strap.',
    notAcceptable:
      'Do not switch to hand-held or crossbody carry. Do not lift, hunch or reshape the shoulder line, and do not move the other arm.',
  },
  crossbody: {
    title: 'CROSSBODY CARRY',
    allowedChange:
      'The only permitted change is a minimal adjustment of one arm only if needed to place the strap over the head or shoulder; the torso does not twist.',
    placement:
      'The strap lies on top of the clothing and runs diagonally across the torso from one shoulder to the opposite hip. The torso and opposite shoulder support the bag at the hip.',
    handPosition:
      'Both hands stay relaxed and do not hold, touch or steady the bag or strap.',
    notAcceptable:
      'Do not move the bag to the hand, the front of the chest or one shoulder, and do not cross the arms or twist the torso.',
  },
  handheld: {
    title: 'HANDHELD CARRY',
    allowedChange:
      'The only permitted change is an adjustment of one arm and hand so the hand closes around the bag\'s top handle, choosing the side with the least departure from Image 1.',
    placement:
      'The palm and fingers grip the top handle, with the bag hanging below the hand at the side. The hand supports the bag.',
    handPosition:
      'The handle sits inside the closed palm and curled fingers in a deliberate grip.',
    notAcceptable:
      'Do not loop the handle around the wrist or hook it over the forearm, and do not leave the hand open or passive. Do not switch to wrist, forearm, shoulder or crossbody carry.',
  },
  forearm: {
    title: 'FOREARM CARRY',
    allowedChange:
      'The only permitted change is a minimal bend of one arm at the elbow, choosing the side with the least departure from Image 1.',
    placement:
      'The bag\'s handles rest in the crook of that elbow against the inner arm, with the forearm supporting the bag and the bag hanging below the forearm.',
    handPosition:
      'That hand stays relaxed and open, not gripping the handles.',
    notAcceptable:
      'Do not hold the handles in the hand, loop them around the wrist, put the bag on the shoulder or let the forearm hang straight and unsupportive.',
  },
  clutch: {
    title: 'CLUTCH CARRY',
    allowedChange:
      'The only permitted change is an adjustment of one arm and hand so the hand holds the clutch against the side, choosing the side with the least departure from Image 1.',
    placement:
      'The clutch rests against the palm and closed fingers at the side, with its body upright or naturally angled. The hand supports it.',
    handPosition:
      'The fingers and thumb close around the clutch\'s edge in a deliberate grip.',
    notAcceptable:
      'Do not tuck it under the arm, hang it from the wrist, hook it over the forearm, put it on the shoulder or leave it loosely balanced on an open hand.',
  },
  wrist: {
    title: 'WRIST CARRY',
    allowedChange:
      'The only permitted change is a small adjustment of one arm, including its wrist and hand, to bring that wrist into a natural carrying position, choosing the side that requires the least departure from Image 1. The shoulder line, torso and other arm stay as in Image 1.',
    placement:
      'The bag\'s own strap or short handle forms a closed loop around that wrist at the wrist joint, just above the base of the hand. The bag hangs below the wrist under its own weight. The wrist loop supports the bag; the hand does not.',
    handPosition:
      'The carrying hand is relaxed and open, with fingers loosely curved. The handle does not pass through the palm or between the fingers, and the hand does not grip, pinch, lift or support the handle.',
    notAcceptable:
      'Holding the bag in the hand, carrying the handle in the palm, hooking it over the fingers or switching to hand-held carry is not acceptable. Do not use a hand-held fallback to satisfy the pose lock; make the wrist adjustment instead.',
  },
  front: {
    title: 'FRONT CARRY',
    allowedChange:
      'The only permitted change is a minimal adjustment of one arm only if needed to place the strap over the head or shoulder; the torso does not twist.',
    placement:
      'The strap lies on top of the clothing, crossing diagonally from one shoulder across the torso, with the bag resting in front of the chest or upper abdomen. The shoulder and torso support it.',
    handPosition:
      'Both hands stay relaxed and do not hold, touch or steady the bag or strap.',
    notAcceptable:
      'Do not move the bag to the hand, the back, the hip or one shoulder, and do not cross the arms or twist the torso.',
  },
  backpack: {
    title: 'BACKPACK CARRY',
    allowedChange:
      'The only permitted change is a minimal adjustment of the shoulders and arms needed to put both straps over the shoulders.',
    placement:
      'Both shoulder straps rest on top of the clothing over the shoulders, with the bag centered behind the back. The shoulders support the bag.',
    handPosition:
      'Both hands stay relaxed and do not hold, pull or touch the straps.',
    notAcceptable:
      'Do not carry it in one hand, on one shoulder or in front of the body. Do not change the torso pose or move the arms beyond seating the straps.',
  },
};

export const CARRY_EXCEPTIONS_MARKER =
  'CARRY EXCEPTIONS — THE ONLY AUTHORISED CHANGES TO POSE AND HAND POSITION.';

export interface CarryException {
  imageNo: number;
  detail: string;
  style: BagCarryStyle;
  rule: CarryRule;
}

export function collectCarryExceptions(garmentImages: readonly GarmentImageSpec[]): CarryException[] {
  return garmentImages.flatMap((garment, index) => {
    if (!garment.carryStyle || !garment.categories.includes('bags')) return [];
    return [{
      imageNo: index + 2,
      detail: garment.detail?.trim() || 'a bag',
      style: garment.carryStyle,
      rule: BAG_CARRY_RULES[garment.carryStyle],
    }];
  });
}

export function renderCarryExceptions(exceptions: readonly CarryException[]): string[] {
  if (exceptions.length === 0) return [];
  return [
    CARRY_EXCEPTIONS_MARKER,
    'Image 1 remains the default source for pose, hand positions, scene, body and background. Only the explicitly listed adjustments below are permitted, only for their named bag and the side stated. No other pose or hand instruction may be read as forbidding these adjustments or as allowing any additional change.',
    ...exceptions.flatMap(({ imageNo, detail, rule }) => [
      `- Image ${imageNo} (${detail}) — ${rule.title}:`,
      `  Allowed change: ${rule.allowedChange}`,
      `  Placement and contact: ${rule.placement}`,
      `  Hand position: ${rule.handPosition}`,
      `  Not acceptable: ${rule.notAcceptable}`,
    ]),
    'Common limits for every carry exception: face, head, body proportions, torso pose outside the named carrying adjustment, legs, feet, the other arm and hand, clothing, background, setting, lighting, camera angle, framing and viewing angle stay exactly as in Image 1. A strap or handle may lie over clothing, but it must not reshape, recolor, replace or obscure the clothing design. Do not distribute a single-arm adjustment across both sides unless the rule explicitly calls for both shoulders or both hands. Image 1 remains authoritative for everything outside the named adjustment.',
  ];
}

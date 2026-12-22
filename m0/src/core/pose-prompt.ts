import type { PosePreset } from './presets.ts';

export type PoseModelStyle = 'original' | 'studio';

export const POSE_ASPECT_RATIO = '2:3';
export const POSE_RESOLUTION = '1K';
export const RESULT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/**
 * original：身份、服装、背景都不变，只改姿势；
 * studio：保留身份，整体换成白底棚拍和统一基础装，再摆姿势。
 * preservePrompt 是导入模特时填写的保真补充关键词，附加在提示词末尾。
 */
export function buildPosePrompt(
  preset: PosePreset,
  style: PoseModelStyle = 'original',
  preservePrompt = '',
): string {
  const extra = preservePrompt.trim();
  const withPreserve = (lines: string[]): string => {
    if (extra) {
      lines.push(`Additional requirements from the user (they may be in Chinese; follow them strictly together with the constraints above): ${extra}`);
    }
    return lines.join('\n');
  };

  if (style === 'studio') {
    return withPreserve([
      'You are editing a full-body source photo of one person to create a clean studio catalog photo.',
      'Keep exactly the same person: same face and facial structure, eyes, nose, mouth, jawline, eyebrows, hairstyle, hairline, skin tone, skin texture and age.',
      'Keep the exact same real body shape, height, shoulder width, waist, hips, leg length and body proportions. Do not slim the body, lengthen the legs, or make the figure more idealized.',
      'Do not beautify or retouch the person: do not slim the face, enlarge the eyes, smooth or lighten the skin, change age, or make the person look like a different or idealized person.',
      'Replace the entire outfit with a plain white crew-neck T-shirt, plain dark straight-leg trousers and plain white low-top sneakers. Remove the original clothing, hats, bags, jewelry and other accessories.',
      'Place the person in front of a seamless plain bright white studio backdrop with soft, even studio lighting and a subtle natural floor shadow. Remove the original background completely.',
      `Use this pose: ${preset.prompt}`,
      'Show the whole body from the top of the head to the feet, centered, with a little space above the head and below the feet. Do not crop the body.',
      'The result must contain exactly one person, photorealistic and unretouched like a real fashion catalog photograph, with natural skin texture, realistic body proportions, natural hands, fingers, legs and feet.',
      'No text, no logo, no watermark, no props, no extra people, no duplicated limbs, no extra fingers.',
    ]);
  }

  return withPreserve([
    'You are editing a full-body fashion photo. Image 1 is the source photo of one person.',
    'Keep exactly the same person: same face and facial structure, eyes, nose, mouth, jawline, eyebrows, hairstyle, hairline, skin tone, skin texture and age.',
    'Keep the exact same real body shape, height, shoulder width, waist, hips, leg length and body proportions. Do not slim the body, lengthen the legs, or make the figure more idealized.',
    'Do not beautify or retouch the person: do not slim the face, enlarge the eyes, smooth or lighten the skin, change age, or make the person look like a different or idealized person.',
    'Keep the same outfit, shoes and accessories, with their exact colors, patterns, fit and details. Do not change the clothing.',
    'Keep the same background, lighting and photographic style.',
    `Change only the pose: ${preset.prompt}`,
    'Show the whole body from the top of the head to the feet, with a little space above the head and below the feet. Do not crop the body.',
    'The result must contain exactly one person, photorealistic and unretouched like a real photograph, with natural skin texture, realistic body proportions, natural hands, fingers, legs and feet.',
    'No text, no logo, no watermark, no extra people, no duplicated limbs, no extra fingers.',
  ]);
}

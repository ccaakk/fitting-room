export type SampleImageSize = '1024x1024' | '1024x1536';

export interface SampleUnit {
  id: string;
  outputFile: string;
  candidates: number;
  width: number;
  height: number;
  size: SampleImageSize;
  background: string;
  prompt: string;
  checks: string[];
}

const NO_ARTIFACTS =
  'One subject only. No text, no logos, no watermarks, no brand tags, no extra people, no extra limbs, no props.';

export const SAMPLE_UNITS: SampleUnit[] = [
  {
    id: 'female-front',
    outputFile: 'fixtures/models/female-front.jpg',
    candidates: 2,
    width: 1024,
    height: 1536,
    size: '1024x1536',
    background: '#f2f2f2',
    prompt:
      'Full-length full-body studio photograph of one adult female model in her late twenties, standing straight and facing the camera directly. Her entire body is visible from the top of her head to the soles of both shoes, including both hands and both feet. Arms relaxed naturally at her sides, feet slightly apart, neutral expression. She wears a plain white crew-neck short-sleeve t-shirt and plain dark navy straight-leg trousers with simple white sneakers. Seamless light gray studio background, soft even lighting, photorealistic, sharp focus. ' +
      NO_ARTIFACTS,
    checks: [
      '单人、明确成年、正面站立',
      '头顶到鞋底完整，双手双脚都在画面内',
      '白 T 恤 + 深色长裤，无多余配饰',
      '无文字、logo、水印、畸形手脚',
    ],
  },
  {
    id: 'male-front',
    outputFile: 'fixtures/models/male-front.jpg',
    candidates: 2,
    width: 1024,
    height: 1536,
    size: '1024x1536',
    background: '#f2f2f2',
    prompt:
      'Full-length full-body studio photograph of one adult male model in his early thirties, standing straight and facing the camera directly. His entire body is visible from the top of his head to the soles of both shoes, including both hands and both feet. Arms relaxed naturally at his sides, feet slightly apart, neutral expression, short neat hair. He wears a plain white crew-neck short-sleeve t-shirt and plain dark charcoal straight-leg trousers with simple white sneakers. Seamless light gray studio background, soft even lighting, photorealistic, sharp focus. ' +
      NO_ARTIFACTS,
    checks: [
      '单人、明确成年、正面站立',
      '头顶到鞋底完整，双手双脚都在画面内',
      '白 T 恤 + 深色长裤，无多余配饰',
      '无文字、logo、水印、畸形手脚',
    ],
  },
  {
    id: 'top-tee',
    outputFile: 'fixtures/garments/top-tee.jpg',
    candidates: 1,
    width: 1024,
    height: 1024,
    size: '1024x1024',
    background: '#ffffff',
    prompt:
      'Top-down flat lay product photograph of exactly one plain white crew-neck short-sleeve cotton t-shirt. The garment is laid flat and centered, entire garment visible from collar to hem and both sleeves. Pure white seamless background, e-commerce product photo, soft even lighting, sharp focus. No person, no hanger, no mannequin, no other clothing, no other objects, no text, no logos, no tags, no watermarks.',
    checks: [
      '恰好一件上装，平铺居中',
      '领口、下摆和两只袖子完整可见',
      '纯白背景，无人物、衣架、其他物品',
      '无文字、logo、水印',
    ],
  },
  {
    id: 'bottom-jeans',
    outputFile: 'fixtures/garments/bottom-jeans.jpg',
    candidates: 1,
    width: 1024,
    height: 1024,
    size: '1024x1024',
    background: '#ffffff',
    prompt:
      'Top-down flat lay product photograph of exactly one pair of plain blue straight-leg denim jeans. The jeans are laid out at full length and centered, entire garment visible including waistband, both legs and both hems. Pure white seamless background, e-commerce product photo, soft even lighting, sharp focus. No person, no hanger, no other clothing, no other objects, no text, no logos, no tags, no watermarks.',
    checks: [
      '恰好一条下装，平铺居中',
      '腰头、两条裤腿和裤脚完整可见',
      '纯白背景，无人物、其他物品',
      '无文字、logo、水印',
    ],
  },
  {
    id: 'dress',
    outputFile: 'fixtures/garments/dress.jpg',
    candidates: 1,
    width: 1024,
    height: 1024,
    size: '1024x1024',
    background: '#ffffff',
    prompt:
      'Top-down flat lay product photograph of exactly one plain navy blue short-sleeve midi dress. The dress is laid flat and centered, entire garment visible from neckline to hem and both sleeves. Pure white seamless background, e-commerce product photo, soft even lighting, sharp focus. No person, no hanger, no mannequin, no other clothing, no other objects, no text, no logos, no tags, no watermarks.',
    checks: [
      '恰好一件连衣裙，平铺居中',
      '领口、袖子和裙摆完整可见',
      '纯白背景，无人物、衣架、其他物品',
      '无文字、logo、水印',
    ],
  },
  {
    id: 'outfit-top-bottom-shoes',
    outputFile: 'fixtures/garments/outfit-top-bottom-shoes.jpg',
    candidates: 1,
    width: 1024,
    height: 1024,
    size: '1024x1024',
    background: '#ffffff',
    prompt:
      'Top-down flat lay product photograph showing exactly three separate items arranged in three non-overlapping groups with clear white space between them: one light blue long-sleeve button-up shirt on the left, one pair of beige straight-leg trousers in the center, and one pair of white sneakers on the right. Every item is complete and fully visible. Pure white seamless background, e-commerce product photo, soft even lighting, sharp focus. No people, no mannequin, no hangers, no extra objects, no text, no logos, no tags, no watermarks.',
    checks: [
      '同一张图内有上装、长裤、鞋三组物品',
      '三组分开摆放、互不遮挡、各自完整可见',
      '纯白背景，无人物、衣架、多余物品',
      '无文字、logo、水印',
    ],
  },
];

export function findSampleUnit(units: SampleUnit[], id: string): SampleUnit {
  const found = units.find((unit) => unit.id === id);
  if (!found) {
    throw new Error(`找不到样图单元 "${id}"，可用：${units.map((unit) => unit.id).join(', ')}`);
  }
  return found;
}

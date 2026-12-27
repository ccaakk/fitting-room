import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import {
  buildGarmentPrompt,
  buildGarmentRequest,
  GARMENT_ASPECT_RATIO,
  runGarmentImageGeneration,
} from '../src/garment-gen.ts';
import { RunBlockedError } from '../src/run-service.ts';
import type { ProviderRunResult, WardrobeRunRecord } from '../src/types.ts';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.05,
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
    ...overrides,
  };
}

async function tinyJpeg(): Promise<Buffer> {
  return sharp({ create: { width: 24, height: 36, channels: 3, background: '#445566' } }).jpeg().toBuffer();
}

test('garment prompt asks for a clean white-background product photo of the garment only', () => {
  const prompt = buildGarmentPrompt('tshirt', '白色');
  assert.match(prompt, /a T-shirt in "白色"/);
  assert.match(buildGarmentPrompt('tshirt', 'white'), /a white T-shirt/);
  assert.match(prompt, /remove the person/i);
  assert.match(prompt, /white background/i);
  assert.match(prompt, /Keep the exact same color, pattern/i);
  assert.match(prompt, /No text, no logo, no watermark/i);

  // 没填颜色时退化为品类本身。
  assert.match(buildGarmentPrompt('jeans'), /a jeans/);
});

test('garment prompt includes the pattern and uses pair wording for shoes', () => {
  const plain = buildGarmentPrompt('shirt', '白色', undefined, 0, { pattern: '条纹' });
  assert.match(plain, /a shirt in "白色" with a "条纹" pattern/);
  const blueprint = buildGarmentPrompt('shirt', 'white', undefined, 0, { blueprint: true, pattern: 'stripes' });
  assert.match(blueprint, /Draw a white shirt with stripes as a clean standalone white-background product photo/);
  // 不传 pattern 时提示词保持原样。
  assert.doesNotMatch(buildGarmentPrompt('shirt', '白色'), /with a "条纹" pattern/);
  // 鞋是成对名词，输出 a pair of ...，不是 a shoes / a sneakers。
  assert.match(buildGarmentPrompt('sneakers', 'black'), /a black pair of sneakers/);
  assert.match(buildGarmentPrompt('boots', '黑色'), /a pair of boots in "黑色"/);
  assert.match(buildGarmentPrompt('shoes'), /a pair of shoes/);
  assert.doesNotMatch(buildGarmentPrompt('shoes'), /a shoes/);
});

test('garment prompt preserves real proportions and reconstructs occluded inner garments', () => {
  const plain = buildGarmentPrompt('shirt', '白色');
  assert.match(plain, /Preserve the real cut and proportions/);
  assert.match(plain, /Do not slim, taper, lengthen, shorten/);
  assert.doesNotMatch(plain, /Reconstruct a complete/);
  assert.doesNotMatch(plain, /covering garment is NOT part/);

  const occluded = buildGarmentPrompt('shirt', '白色', {
    occluded: true,
    visibleParts: ['collar', 'cuff'],
    layer: 0,
  });
  assert.match(occluded, /shows only the visible parts of this garment \(collar, cuff\)/);
  assert.match(occluded, /Reconstruct a complete/);
  assert.match(occluded, /Never copy the covering garment/);
  assert.doesNotMatch(occluded, /USER NOTES FOR THE HIDDEN PARTS/);

  const hinted = buildGarmentPrompt('shirt', '白色', {
    occluded: true,
    visibleParts: ['collar', 'cuff'],
    reconstructionHint: '纯白衬衫，不要羊毛内衬',
  });
  assert.match(hinted, /USER NOTES FOR THE HIDDEN PARTS/);
  assert.match(hinted, /纯白衬衫，不要羊毛内衬/);
  assert.match(hinted, /authoritative over guesses from the visible parts/);
  assert.match(hinted, /or invent hidden details the notes rule out/);

  // 非遮挡单品即使带了说明，也不能进入提示词。
  const notOccluded = buildGarmentPrompt('shirt', '白色', { reconstructionHint: '不要羊毛内衬' });
  assert.doesNotMatch(notOccluded, /USER NOTES FOR THE HIDDEN PARTS/);
  assert.doesNotMatch(notOccluded, /不要羊毛内衬/);

  const shaped = buildGarmentPrompt('knit', 'beige', { fit: 'loose', hemLandmark: 'hip' });
  assert.match(shaped, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
  assert.match(shaped, /hangs loosely away from the body/);
  assert.match(shaped, /The hem must end exactly at the hip bone/);
  assert.match(shaped, /authoritative and overrides the cut visible in Image 1/);
  assert.doesNotMatch(shaped, /Preserve the real cut and proportions/);
});

test('garment prompt uses accessory size instructions for scarves and ties', () => {
  const scarf = buildGarmentPrompt('scarf', '灰色', { scarfLength: 'knee', scarfWidth: 'wide' });
  assert.match(scarf, /a scarf in "灰色"/);
  assert.match(scarf, /GARMENT SIZE AND PROPORTIONS — HIGHEST PRIORITY/);
  assert.match(scarf, /worn hanging freely from the neck, its ends reach the knee/);
  assert.match(scarf, /It is a wide scarf, clearly wider than an open hand/);
  assert.match(scarf, /The resulting width and length must be clearly visible in the product photo\./);
  assert.doesNotMatch(scarf, /shoulder seam position/);
  assert.doesNotMatch(scarf, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);

  const tie = buildGarmentPrompt('tie', '藏青', { tieWidth: 'skinny', tieLength: 'long' });
  assert.match(tie, /a skinny tie: a narrow blade/);
  assert.match(tie, /the tip ends below the waistband/);
  assert.match(tie, /GARMENT SIZE AND PROPORTIONS — HIGHEST PRIORITY/);

  const shawl = buildGarmentPrompt('shawl', '米色', { scarfLength: 'hip' });
  assert.match(shawl, /a shawl in "米色"/);
  assert.match(shawl, /GARMENT SIZE AND PROPORTIONS — HIGHEST PRIORITY/);

  // 没有尺寸属性时走配饰的尺寸 fallback，不提肩缝 / 袖长。
  const plainScarf = buildGarmentPrompt('scarf', '灰色');
  assert.match(plainScarf, /Preserve the real size and proportions seen in Image 1: the same width and length\./);
  assert.doesNotMatch(plainScarf, /shoulder seam position/);
  const plainTie = buildGarmentPrompt('tie', '藏青');
  assert.match(plainTie, /Preserve the real size and proportions seen in Image 1/);
});

test('garment prompt completes strongly confirmed occluded outerwear and bottoms with an occluder and a structure template', () => {
  const jacket = buildGarmentPrompt('outerwear', '藏青', {
    occluded: true,
    occludedBy: 'scarf',
    occlusionConfidence: 'strong',
    visibleParts: ['collar', 'sleeve'],
  });
  assert.match(jacket, /with a scarf covering the rest/);
  assert.match(jacket, /Reconstruct a complete/);
  assert.match(jacket, /STRUCTURE OF THE COMPLETE GARMENT/);
  assert.match(jacket, /a jacket or coat: a collar or neckline, a full-length front opening/);
  assert.match(jacket, /Never copy the covering garment/);

  const trousers = buildGarmentPrompt('slacks', '灰色', {
    occluded: true,
    occludedBy: 'tie',
    occlusionConfidence: 'strong',
  });
  assert.match(trousers, /with a tie covering the rest/);
  assert.match(trousers, /a pair of trousers: a waistband, a front fly or closure, two legs/);

  const skirt = buildGarmentPrompt('skirt', '黑色', {
    occluded: true,
    occludedBy: 'outerwear',
    occlusionConfidence: 'strong',
  });
  assert.match(skirt, /with a jacket covering the rest/);
  assert.match(skirt, /a skirt: a waistband and one continuous skirt body/);

  // 蓝图分支同样带遮挡物和结构模板。
  const blueprint = buildGarmentPrompt(
    'outerwear',
    '藏青',
    { occluded: true, occludedBy: 'scarf', occlusionConfidence: 'strong', hemLandmark: 'hip' },
    0,
    { blueprint: true },
  );
  assert.match(blueprint, /with a scarf covering the rest/);
  assert.match(blueprint, /STRUCTURE OF THE COMPLETE GARMENT/);
  assert.match(blueprint, /a jacket or coat: a collar or neckline/);

  // 未知遮挡物回落通用措辞，不把未知 id 拼进提示词。
  const unknown = buildGarmentPrompt('outerwear', '藏青', {
    occluded: true,
    occludedBy: 'unicorn',
    occlusionConfidence: 'strong',
  });
  assert.match(unknown, /with other clothing or the wearer covering the rest/);
  assert.doesNotMatch(unknown, /unicorn/);
});

test('garment prompt does not complete weakly confirmed occluded outerwear or bottoms', () => {
  const weak = buildGarmentPrompt('outerwear', '黑色', {
    occluded: true,
    occludedBy: 'scarf',
    occlusionConfidence: 'weak',
    reconstructionHint: '带毛领',
  });
  assert.doesNotMatch(weak, /Reconstruct a complete/);
  assert.doesNotMatch(weak, /STRUCTURE OF THE COMPLETE GARMENT/);
  assert.doesNotMatch(weak, /USER NOTES FOR THE HIDDEN PARTS/);
  assert.doesNotMatch(weak, /with a scarf covering/);
  assert.match(weak, /remove the person/i);

  // 缺少置信度的旧数据同样不按遮挡补全。
  const legacy = buildGarmentPrompt('jeans', '蓝色', { occluded: true, visibleParts: ['waistband'] });
  assert.doesNotMatch(legacy, /Reconstruct a complete/);
  assert.match(legacy, /remove the person/i);

  // 内搭上装仍按原规则补全（即使弱证据），并点名遮挡物。
  const inner = buildGarmentPrompt('shirt', '白色', {
    occluded: true,
    occlusionConfidence: 'weak',
    occludedBy: 'outerwear',
    visibleParts: ['collar'],
  });
  assert.match(inner, /with a jacket covering the rest/);
  assert.match(inner, /Reconstruct a complete/);
  assert.doesNotMatch(inner, /STRUCTURE OF THE COMPLETE GARMENT/);
});

test('garment prompt references detail photos as Images 2..N only when present', () => {
  const plain = buildGarmentPrompt('shirt', '白色');
  assert.doesNotMatch(plain, /close-up detail photo/i);

  const one = buildGarmentPrompt('shirt', '白色', undefined, 1);
  assert.match(one, /Image 2 is a close-up detail photo of the same garment/);
  assert.match(one, /follow the detail photo/);
  assert.match(one, /fabric texture, weave or knit, pattern, print, buttons/);
  assert.match(one, /it only describes details/i);
  assert.doesNotMatch(one, /Images 2-/);

  const three = buildGarmentPrompt('shirt', '白色', undefined, 3);
  assert.match(three, /Images 2-4 are close-up detail photos of the same garment/);
  assert.match(three, /follow the detail photo/);
  assert.match(three, /they show/);
  assert.match(three, /do not copy the background, hands, hangers or props from the detail photos/i);
  assert.match(three, /still come from Image 1/);
});

test('buildGarmentRequest builds gemini inlineData bodies and media protocol params', () => {
  const source = { bytes: Buffer.from([1, 2, 3]), mime: 'image/jpeg' };
  const gemini = buildGarmentRequest('prompt text', source, {
    ...makeConfig().relay,
    model: 'banana-3',
    protocol: 'gemini',
  });
  const contents = gemini.contents as Array<{ parts: Array<Record<string, unknown>> }>;
  assert.deepEqual(contents[0]!.parts[0], { inlineData: { mimeType: 'image/jpeg', data: 'AQID' } });
  assert.deepEqual(contents[0]!.parts[1], { text: 'prompt text' });
  const config = gemini.generationConfig as { imageConfig: { aspectRatio: string } };
  assert.equal(config.imageConfig.aspectRatio, GARMENT_ASPECT_RATIO);

  const media = buildGarmentRequest('prompt text', source, makeConfig().relay);
  assert.equal(media.model, 'tt-image-2.5');
  assert.equal(media.prompt, 'prompt text');
  const params = media.params as Record<string, unknown>;
  assert.deepEqual(params.images, ['data:image/jpeg;base64,AQID']);
  assert.equal(params.aspect_ratio, '1:1');
  assert.equal(params.resolution, '1K');
  assert.equal(params.version, 'flare');

  const bananaMedia = buildGarmentRequest('p', source, {
    ...makeConfig().relay,
    model: 'banana-3',
    protocol: 'media',
  });
  assert.equal((bananaMedia.params as Record<string, unknown>).aspectRatio, '1:1');
});

test('buildGarmentRequest appends detail images after the source image in both protocols', () => {
  const source = { bytes: Buffer.from([1, 2, 3]), mime: 'image/jpeg' };
  const details = [
    { bytes: Buffer.from([4, 5]), mime: 'image/jpeg' },
    { bytes: Buffer.from([6, 7]), mime: 'image/jpeg' },
  ];

  const gemini = buildGarmentRequest(
    'prompt text',
    source,
    { ...makeConfig().relay, model: 'banana-3', protocol: 'gemini' },
    details,
  );
  const parts = (gemini.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!.parts;
  assert.equal(parts.length, 4);
  assert.deepEqual(parts[0], { inlineData: { mimeType: 'image/jpeg', data: 'AQID' } });
  assert.deepEqual(parts[1], { inlineData: { mimeType: 'image/jpeg', data: 'BAU=' } });
  assert.deepEqual(parts[2], { inlineData: { mimeType: 'image/jpeg', data: 'Bgc=' } });
  assert.deepEqual(parts[3], { text: 'prompt text' });

  const media = buildGarmentRequest('prompt text', source, makeConfig().relay, details);
  assert.deepEqual((media.params as Record<string, unknown>).images, [
    'data:image/jpeg;base64,AQID',
    'data:image/jpeg;base64,BAU=',
    'data:image/jpeg;base64,Bgc=',
  ]);

  assert.throws(
    () => buildGarmentRequest('prompt text', source, makeConfig().relay, Array.from({ length: 5 }, () => details[0]!)),
    /细节图最多 4 张/,
  );
});

test('garment generation succeeds, normalizes the image, records the run and never writes a result file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-garment-'));
  try {
    const ledger: WardrobeRunRecord[] = [];
    const generated = await tinyJpeg();
    const outcome = await runGarmentImageGeneration({
      image: await tinyJpeg(),
      subcategory: 'tshirt',
      color: '白色',
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      execute: async (): Promise<ProviderRunResult> => ({
        status: 'succeeded',
        providerTaskId: 'task-g1',
        resultUrl: `data:image/jpeg;base64,${generated.toString('base64')}`,
        totalLatencyMs: 10,
        usage: { cost: 0.03 },
      }),
    });

    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.kind, 'garment');
    assert.equal(outcome.record.model, 'tt-image-2.5');
    assert.equal(outcome.record.subcategory, 'tshirt');
    assert.equal(outcome.record.color, '白色');
    assert.equal(outcome.record.estimatedSummary, '单品图 T恤 白色 · tt-image-2.5');
    assert.equal(outcome.record.actualCostCny, 0.03);
    assert.ok(outcome.image && outcome.image.length > 0);
    assert.equal(ledger.length, 1);

    const runDir = join(dir, outcome.record.runId);
    assert.ok(existsSync(join(runDir, 'request.json')));
    assert.ok(existsSync(join(runDir, 'response.json')));
    assert.ok(existsSync(join(runDir, 'summary.json')));
    assert.equal(existsSync(join(runDir, 'result.jpg')), false);
    const request = readFileSync(join(runDir, 'request.json'), 'utf8');
    assert.doesNotMatch(request, /base64,[A-Za-z0-9+/]{40}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('garment generation sends detail images as extra references and mentions them in the prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-garment-details-'));
  try {
    const generated = await tinyJpeg();
    const bodies: Array<Record<string, unknown>> = [];
    const outcome = await runGarmentImageGeneration({
      image: await tinyJpeg(),
      detailImages: [await tinyJpeg(), await tinyJpeg()],
      subcategory: 'tshirt',
      color: '白色',
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (_config, body): Promise<ProviderRunResult> => {
        bodies.push(body);
        return {
          status: 'succeeded',
          providerTaskId: 'task-g2',
          resultUrl: `data:image/jpeg;base64,${generated.toString('base64')}`,
          totalLatencyMs: 10,
        };
      },
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(bodies.length, 1);
    const prompt = bodies[0]!.prompt as string;
    assert.match(prompt, /Images 2-3 are close-up detail photos/);
    const params = bodies[0]!.params as { images: string[] };
    assert.equal(params.images.length, 3);
    assert.equal(params.images.every((image) => image.startsWith('data:image/jpeg;base64,')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('garment generation refuses without a relay key and settles failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-garment-fail-'));
  try {
    const noKey = makeConfig();
    noKey.relay.apiKey = undefined;
    await assert.rejects(
      () =>
        runGarmentImageGeneration({
          image: Buffer.from('x'),
          subcategory: 'tshirt',
          config: noKey,
          runsDir: dir,
          recordLedger: () => {},
        }),
      (error: unknown) => error instanceof RunBlockedError,
    );

    const ledger: WardrobeRunRecord[] = [];
    const failed = await runGarmentImageGeneration({
      image: await tinyJpeg(),
      subcategory: 'jeans',
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      execute: async (): Promise<ProviderRunResult> => ({
        status: 'failed',
        totalLatencyMs: 3,
        error: 'upstream failed',
      }),
    });
    assert.equal(failed.record.status, 'failed');
    assert.equal(failed.image, undefined);
    assert.equal(ledger.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('garment prompt with a blueprint puts shape on Image 1 and design on Image 2', () => {
  const prompt = buildGarmentPrompt(
    'knit',
    'beige',
    { fit: 'loose', hemLandmark: 'hip', sleeveLength: 'long', drape: 'fluid' },
    2,
    { blueprint: true },
  );
  assert.match(prompt, /silhouette blueprint in Image 1/);
  assert.match(prompt, /Image 1 is a geometry guide only/);
  assert.match(prompt, /flat, outline-only line diagram/);
  assert.match(prompt, /do not render the garment as a flat or vector-like shape/i);
  assert.match(prompt, /do not reproduce the body diagram, guide lines, labels, caption or any text/i);
  assert.match(prompt, /Image 2 is the reference photo of the actual garment/);
  assert.match(prompt, /Take colour, pattern, print, buttons, zipper, collar, fabric texture, weave or knit, thickness, natural folds and every design detail from Image 2/);
  assert.match(prompt, /Render the garment as real cloth with natural folds and drape/);
  // 蓝图模式也保留垂坠感文字指令，避免只照平面轮廓画。
  assert.match(prompt, /GARMENT SHAPE AND DRAPE/);
  assert.match(prompt, /The fabric is fluid and drapes softly, following gravity\./);
  assert.match(prompt, /Images 3-4 are close-up detail photos/);
  assert.match(prompt, /overall cut comes from Image 1/);
  assert.doesNotMatch(prompt, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
  assert.doesNotMatch(prompt, /overrides the cut visible in Image 1/);
});

test('garment blueprint prompt forces an unusually long outline (mid-calf hoodie) over the reference photo', () => {
  const prompt = buildGarmentPrompt(
    'hoodie',
    'grey',
    { fit: 'loose', silhouette: 'boxy', hemLandmark: 'mid-calf', sleeveLength: 'long' },
    0,
    { blueprint: true },
  );
  assert.match(prompt, /LENGTH AND SILHOUETTE OVERRIDE — Image 1's outline is deliberate/);
  assert.match(prompt, /for example a hoodie with its hem at mid-calf/);
  assert.match(prompt, /do not let the cut or length of the garment in Image 2 pull it back to a standard hip-length or knee-length version/);
  assert.match(prompt, /halfway between the knee and the ankle/);
  assert.match(prompt, /do not shorten the garment or fall back to the usual length for this garment type/);
  assert.doesNotMatch(prompt, /overrides the cut visible in Image 1/);
});

test('shoe blueprint prompt uses side-view wording with heel and boot shaft height', () => {
  const prompt = buildGarmentPrompt(
    'boots',
    '黑色',
    { heelHeight: 'high', bootShaftHeight: 'knee' },
    0,
    { blueprint: true },
  );
  assert.match(prompt, /a pair of boots in "黑色"/);
  assert.match(prompt, /side-view shoe blueprint in Image 1/);
  assert.match(prompt, /toe shape, sole thickness, heel height and boot shaft height/);
  assert.match(prompt, /HEIGHT AND SILHOUETTE OVERRIDE — Image 1's outline is deliberate/);
  assert.match(prompt, /Show the pair of shoes side by side in side view or a slight three-quarter angle/);
  assert.match(prompt, /The boot shaft ends at the knee/);
  assert.match(prompt, /It has a high heel about 8–10 cm high/);
  assert.doesNotMatch(prompt, /shoulder seam position/);
  assert.doesNotMatch(prompt, /where the hem and cuffs land/);

  // 没有蓝图走普通路径时，鞋也不提肩缝 / 袖长 / 下摆。
  const fallback = buildGarmentPrompt('sneakers', '白色', { heelHeight: 'flat' });
  assert.match(fallback, /GARMENT SIZE AND PROPORTIONS — HIGHEST PRIORITY/);
  assert.match(fallback, /It has a flat sole/);
  assert.doesNotMatch(fallback, /shoulder seam position/);
  assert.doesNotMatch(fallback, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
});

test('wig garment prompt extracts only the wig and never uses the single-garment or blueprint template', () => {
  const prompt = buildGarmentPrompt('wig', '银色', { fit: 'loose', silhouette: 'a-line' }, 0, { blueprint: true });
  assert.match(prompt, /Extract only the wig from Image 1 and turn it into a clean standalone white-background product photo of a wig in "银色"/);
  assert.match(prompt, /Remove the person, face, head, mannequin, stand, body, hands, clothing, natural hair and background completely; keep only the wig itself\./);
  assert.match(prompt, /Keep the wig's exact colour, highlights, roots, length, cut, bangs, parting, curls or waves, ponytail or bun, fibre and volume\./);
  assert.match(prompt, /Keep hair accessories that are attached to or part of the wig; do not add accessories that are not shown\./);
  assert.match(prompt, /Never include the person's face, scalp, ears, neck or natural hair\./);
  assert.match(prompt, /Show the whole wig from the crown and hairline to the ends/);
  assert.match(prompt, /No text, no logo, no watermark, no props, no extra items, no people, no mannequins, no stands\./);
  assert.match(prompt, /Output a square product photo\./);
  // 假发不套单件衣物版型 / 蓝图模板。
  assert.doesNotMatch(prompt, /Extract the garment from Image 1/);
  assert.doesNotMatch(prompt, /Keep only this single garment/);
  assert.doesNotMatch(prompt, /silhouette blueprint in Image 1/);
  assert.doesNotMatch(prompt, /shoulder seam position/);
  assert.doesNotMatch(prompt, /hem landing/);
  // 带细节特写时同样要求只保留假发，不抄细节图里的脸、支架或头模。
  const withDetail = buildGarmentPrompt('wig', '银色', undefined, 1);
  assert.match(withDetail, /Image 2 is a close-up detail photo of the same wig\./);
  assert.match(withDetail, /Do not copy the background, face, hands, stand or mannequin head from the detail photo\./);
});

test('costume garment prompt keeps the whole look from headwear to shoes and ignores old shape attributes', () => {
  const prompt = buildGarmentPrompt(
    'costume',
    '红色',
    { fit: 'loose', silhouette: 'a-line', hemLandmark: 'knee', sleeveLength: 'long' },
    0,
    { blueprint: true },
  );
  assert.match(prompt, /Extract the complete look from Image 1/);
  assert.match(prompt, /full-body outfit photo of a costume in "红色"/);
  assert.match(prompt, /lower-body garments/);
  assert.match(prompt, /socks or stockings/);
  assert.match(prompt, /headwear or headpiece/);
  assert.match(prompt, /wig or hairstyle/);
  assert.match(
    prompt,
    /Never drop, crop, hide or replace any piece, never turn it into only the upper-body garment, and never replace it with a single dress\./,
  );
  assert.match(prompt, /from head to shoes/);
  assert.doesNotMatch(prompt, /hem ends at the knee/);
  assert.doesNotMatch(prompt, /Keep only this single garment/);
  assert.doesNotMatch(prompt, /silhouette blueprint in Image 1/);
  assert.doesNotMatch(prompt, /Image 1 is a geometry guide only/);
});

test('costume garment prompt removes bare legs and keeps legwear only up to its own height', () => {
  // 裸腿：白腿/身体涂装是皮肤不是造型，要求随身体一起移除，不能画成白丝袜/白腿，也不列袜类。
  const bare = buildGarmentPrompt('costume', '白色', undefined, 0, { legsBare: true });
  assert.match(bare, /LEGS AND SKIN — HIGHEST PRIORITY: the person's legs in Image 1 are bare skin, not part of the outfit\./);
  assert.match(bare, /do NOT draw any legs, bare skin, mannequin legs, tights, stockings or white\/pale leg shapes/);
  assert.match(bare, /Never turn pale, white, smooth or body-painted bare legs into white stockings, white leggings or white legs\./);
  assert.match(bare, /There is no legwear in this look — do not add any socks, stockings or tights\./);
  assert.match(bare, /lower-body garments \(trousers, skirt or shorts\), shoes, leg accessories \(garter belts, garters, leg rings, thigh straps, ankle chains or anklets, leg bands or ribbons\), headwear or headpiece/);
  assert.doesNotMatch(bare, /socks or stockings/);
  assert.match(bare, /leave the leg area empty of legs and skin, with no leg-shaped surface of any colour/);
  // 腿上的饰品属于造型：裸腿也要保留，单独呈现，不画腿和皮肤。
  assert.match(bare, /Keep any leg accessories worn in Image 1 \(garter belts, garters, leg rings, thigh straps, ankle chains or anklets, leg bands or ribbons\) as part of the look: show them on their own at the same position in the outfit, floating or laid flat, with no leg, skin or leg-shaped form inside or under them — they are accessories, not legs\./);
  assert.match(bare, /only leg accessories, if the look has any, are shown in that area as standalone items with no leg or skin under them/);

  // 自带袜类：袜子/丝袜/连裤袜要保留到各自在腿上的高度（短袜/及膝袜/过膝袜/连裤袜），袜口外的裸腿不能画。
  const hosiery = buildGarmentPrompt('costume', '白色', undefined, 0, { legsBare: false });
  assert.match(hosiery, /LEGS AND SKIN — HIGHEST PRIORITY: Image 1 shows legwear \(socks, stockings or tights\) as part of this look\./);
  assert.match(hosiery, /ending at the same height on the leg as in Image 1 — ankle socks, crew socks, knee-high or over-knee socks, thigh-high stockings, or waist-high tights or pantyhose/);
  assert.match(hosiery, /do NOT draw the bare legs, knees, thighs or skin above, below or beyond it/);
  assert.match(hosiery, /do not lengthen short socks into tights or shorten tights into shorter socks/);
  assert.match(hosiery, /Keep any leg accessories worn in Image 1 .* shown on their own with no leg or skin under them, even when they sit above knee-high or thigh-high legwear\./);
  assert.match(hosiery, /socks or stockings, shoes, leg accessories/);
  assert.doesNotMatch(hosiery, /There is no legwear in this look/);

  // 缺省（旧任务/手动上传）：兜底要求裸腿不当衣物，只在明确是穿着袜类时保留袜类。
  const unknown = buildGarmentPrompt('costume', '白色');
  assert.match(unknown, /bare legs are the person's body, not clothing — never reproduce bare legs or bare skin/);
  assert.match(unknown, /Keep socks, stockings or tights only when they are clearly worn legwear in Image 1/);
  assert.match(unknown, /ending where they end on the leg \(ankle, knee, over-knee or thigh\)/);
  assert.match(unknown, /Keep any leg accessories worn in Image 1 .* shown on their own with no leg or skin under them\./);

  // 非整套造型不使用这套腿部规则。
  const ordinary = buildGarmentPrompt('dress', '白色', undefined, 0, { legsBare: true });
  assert.doesNotMatch(ordinary, /LEGS AND SKIN — HIGHEST PRIORITY/);
});

test('costume garment generation sends no blueprint even when old shape attributes are present', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-garment-costume-'));
  try {
    const generated = await tinyJpeg();
    const bodies: Array<Record<string, unknown>> = [];
    const outcome = await runGarmentImageGeneration({
      image: await tinyJpeg(),
      subcategory: 'costume',
      color: '红色',
      garmentAttributes: { fit: 'loose', silhouette: 'a-line', hemLandmark: 'knee', sleeveLength: 'long' },
      legsBare: true,
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (_config, body): Promise<ProviderRunResult> => {
        bodies.push(body);
        return {
          status: 'succeeded',
          providerTaskId: 'task-costume-g1',
          resultUrl: `data:image/jpeg;base64,${generated.toString('base64')}`,
          totalLatencyMs: 10,
        };
      },
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.blueprintUsed, undefined);
    const body = bodies[0]!;
    const images = (body.params as { images: string[] }).images;
    assert.equal(images.length, 1);
    assert.equal(images[0]!.startsWith('data:image/jpeg;base64,'), true);
    assert.match(body.prompt as string, /complete look from Image 1/);
    assert.match(body.prompt as string, /LEGS AND SKIN — HIGHEST PRIORITY: the person's legs in Image 1 are bare skin/);
    assert.ok(!existsSync(join(dir, outcome.record.runId, 'shape-blueprint.png')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('garment generation builds a shoe blueprint for boots with shoe attributes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-garment-shoe-blueprint-'));
  try {
    const generated = await tinyJpeg();
    const bodies: Array<Record<string, unknown>> = [];
    const outcome = await runGarmentImageGeneration({
      image: await tinyJpeg(),
      subcategory: 'boots',
      color: '黑色',
      garmentAttributes: { heelHeight: 'high', bootShaftHeight: 'knee' },
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (_config, body): Promise<ProviderRunResult> => {
        bodies.push(body);
        return {
          status: 'succeeded',
          providerTaskId: 'task-shoe-g1',
          resultUrl: `data:image/jpeg;base64,${generated.toString('base64')}`,
          totalLatencyMs: 10,
        };
      },
    });
    assert.equal(outcome.record.status, 'succeeded');
    const body = bodies[0]!;
    assert.match(body.prompt as string, /side-view shoe blueprint in Image 1/);
    const images = (body.params as { images: string[] }).images;
    assert.equal(images.length, 2);
    assert.equal(images[0]!.startsWith('data:image/png;base64,'), true);
    assert.ok(existsSync(join(dir, outcome.record.runId, 'shape-blueprint.png')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildGarmentRequest puts the blueprint first, then the source photo, then detail photos', () => {
  const blueprint = { bytes: Buffer.from([9, 9, 9]), mime: 'image/png' };
  const source = { bytes: Buffer.from([1, 2, 3]), mime: 'image/jpeg' };
  const detail = { bytes: Buffer.from([4, 5]), mime: 'image/jpeg' };

  const gemini = buildGarmentRequest(
    'prompt text',
    source,
    { ...makeConfig().relay, model: 'banana-3', protocol: 'gemini' },
    [detail],
    blueprint,
  );
  const parts = (gemini.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!.parts;
  assert.deepEqual(parts[0], { inlineData: { mimeType: 'image/png', data: 'CQkJ' } });
  assert.deepEqual(parts[1], { inlineData: { mimeType: 'image/jpeg', data: 'AQID' } });
  assert.deepEqual(parts[2], { inlineData: { mimeType: 'image/jpeg', data: 'BAU=' } });

  const media = buildGarmentRequest('prompt text', source, makeConfig().relay, [detail], blueprint);
  assert.deepEqual((media.params as Record<string, unknown>).images, [
    'data:image/png;base64,CQkJ',
    'data:image/jpeg;base64,AQID',
    'data:image/jpeg;base64,BAU=',
  ]);
});

test('garment generation with shape attributes sends the generated blueprint as Image 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-garment-blueprint-'));
  try {
    const generated = await tinyJpeg();
    const bodies: Array<Record<string, unknown>> = [];
    const outcome = await runGarmentImageGeneration({
      image: await tinyJpeg(),
      subcategory: 'knit',
      color: 'beige',
      garmentAttributes: { fit: 'loose', hemLandmark: 'hip', sleeveLength: 'long' },
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (_config, body): Promise<ProviderRunResult> => {
        bodies.push(body);
        return {
          status: 'succeeded',
          providerTaskId: 'task-g3',
          resultUrl: `data:image/jpeg;base64,${generated.toString('base64')}`,
          totalLatencyMs: 10,
        };
      },
    });
    assert.equal(outcome.record.status, 'succeeded');
    const body = bodies[0]!;
    const prompt = body.prompt as string;
    assert.match(prompt, /silhouette blueprint in Image 1/);
    assert.doesNotMatch(prompt, /overrides the cut visible in Image 1/);
    const images = (body.params as { images: string[] }).images;
    assert.equal(images.length, 2);
    assert.equal(images[0]!.startsWith('data:image/png;base64,'), true);
    assert.ok(existsSync(join(dir, outcome.record.runId, 'shape-blueprint.png')));
    // 默认（未显式开 RELAY_SHAPE_CHECK / 未配视觉模型）只出图一次，不做生成后核对。
    assert.equal(bodies.length, 1);
    assert.equal(outcome.record.shapeCheck, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('garment generation checks the result shape and repairs mismatches once without the old photo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-garment-shapecheck-'));
  try {
    const generated = await tinyJpeg();
    const repaired = await sharp({ create: { width: 24, height: 36, channels: 3, background: '#aa3333' } }).jpeg().toBuffer();
    const generationBodies: Array<Record<string, unknown>> = [];
    const repairBodies: Array<Record<string, unknown>> = [];
    const outcome = await runGarmentImageGeneration({
      image: await tinyJpeg(),
      subcategory: 'knit',
      color: 'beige',
      garmentAttributes: { fit: 'loose', hemLandmark: 'hip', sleeveLength: 'long' },
      config: {
        ...makeConfig(),
        relay: { ...makeConfig().relay, visionModel: 'vision-1', shapeCheck: true },
      },
      runsDir: dir,
      recordLedger: () => {},
      execute: async (_config, body) => {
        generationBodies.push(body);
        return {
          status: 'succeeded',
          providerTaskId: 'task-g4',
          resultUrl: `data:image/jpeg;base64,${generated.toString('base64')}`,
          totalLatencyMs: 10,
        };
      },
      shapeVisionExecute: async () => ({
        status: 'succeeded',
        totalLatencyMs: 10,
        content: JSON.stringify({
          fields: {
            fit: { visible: true, value: 'loose' },
            hemLandmark: { visible: true, value: 'knee' },
            sleeveLength: { visible: true, value: 'long' },
          },
        }),
      }),
      shapeRepairExecute: async (_config, body) => {
        repairBodies.push(body);
        return {
          status: 'succeeded',
          providerTaskId: 'task-g4-repair',
          resultUrl: `data:image/jpeg;base64,${repaired.toString('base64')}`,
          totalLatencyMs: 10,
        };
      },
    });

    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.blueprintUsed, true);
    assert.equal(outcome.record.shapeCheck?.status, 'mismatch');
    assert.deepEqual(outcome.record.shapeCheck?.mismatches.map((m) => m.field), ['hemLandmark']);
    assert.equal(outcome.record.shapeRepair?.status, 'succeeded');
    assert.deepEqual(outcome.record.shapeRepair?.fields, ['hemLandmark']);
    assert.equal(repairBodies.length, 1);
    const images = (repairBodies[0]!.params as { images: string[] }).images;
    assert.equal(images.length, 2, 'repair sends only result + blueprint, never the old garment photo');
    assert.equal(images[1]!.startsWith('data:image/png;base64,'), true);
    assert.match(repairBodies[0]!.prompt as string, /Hem length: currently hem ends at the knee; it must be hem ends at the hip/);
    assert.ok(outcome.image && outcome.image.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('garment prompt preserves high-low hems and open slits instead of flattening them', () => {
  const prompt = buildGarmentPrompt('high-low-dress', '浅蓝', {
    hemShape: 'high-low',
    hemLandmark: 'upper-thigh',
    backHemLandmark: 'ankle',
    slit: 'both-sides',
    slitLandmark: 'upper-thigh',
  });
  assert.match(prompt, /do not shorten the back to the front length/i);
  assert.match(prompt, /do not sew them closed/i);
  assert.match(prompt, /keep the opening real and open/i);
});

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import type { ChatCompletionResult } from '../src/providers/relay-vision.ts';
import { RunBlockedError } from '../src/run-service.ts';
import { QuotaExceededError, type RunReservation } from '../src/run-store.ts';
import type { PoseRunRecord, RunRecord, WardrobeRunRecord } from '../src/types.ts';
import {
  buildVisionPrompt,
  cropCandidate,
  legwearAuditWarnings,
  parseLegwearCheck,
  parseVisionOutput,
  planVisionCandidates,
  resolveBbox,
  runWardrobeVisionParse,
} from '../src/wardrobe-vision.ts';
import { GARMENT_TAXONOMY } from '../src/wardrobe.ts';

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
      visionModel: 'gemini-2.5-flash',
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

async function flatJpeg(width = 200, height = 300): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#445566' } }).jpeg().toBuffer();
}

test('vision prompt lists every taxonomy subcategory id and asks for JSON with normalized bboxes', () => {
  const prompt = buildVisionPrompt();
  for (const group of GARMENT_TAXONOMY) {
    for (const sub of group.subcategories) {
      assert.ok(prompt.includes(sub.id), `prompt 缺少细分 ${sub.id}`);
    }
  }
  assert.match(prompt, /JSON only/i);
  assert.match(prompt, /0-1000/);
  assert.match(prompt, /bbox/);
  assert.match(prompt, /At most 10 items/i);
  assert.match(prompt, /main person/i);
  assert.match(prompt, /"action"/);
  assert.match(prompt, /Chinese label/i);
  assert.match(prompt, /English pose instruction/i);
  assert.match(prompt, /empty strings/i);
});

test('parseVisionOutput handles plain JSON, code fences, surrounding text and malformed output', () => {
  const plain = parseVisionOutput('{"items":[{"subcategory":"tshirt","color":"白色","bbox":[1,2,3,4]}]}');
  assert.equal(plain.ok, true);
  assert.equal(plain.ok && plain.items.length, 1);

  const fenced = parseVisionOutput('```json\n{"items":[]}\n```');
  assert.equal(fenced.ok, true);
  assert.deepEqual(fenced.ok && fenced.items, []);

  const chatty = parseVisionOutput('Here you go:\n{"items":[{"subcategory":"jeans"}]}\nDone.');
  assert.equal(chatty.ok, true);

  assert.equal(parseVisionOutput('not json').ok, false);
  assert.equal(parseVisionOutput('{"items": "nope"}').ok, false);
  assert.equal(parseVisionOutput('{"other": []}').ok, false);
});

test('parseVisionOutput extracts a normalized pose action and tolerates missing or empty actions', () => {
  const withAction = parseVisionOutput(
    JSON.stringify({
      action: { label: '  侧身   叉腰 ', prompt: ' standing with right hand on hip,\n looking at the camera ' },
      items: [],
    }),
  );
  assert.equal(withAction.ok, true);
  assert.deepEqual(withAction.ok && withAction.action, {
    label: '侧身 叉腰',
    prompt: 'standing with right hand on hip, looking at the camera',
  });

  const noAction = parseVisionOutput('{"items":[]}');
  assert.equal(noAction.ok && noAction.action, null);

  const badAction = parseVisionOutput('{"action":"hand on hip","items":[]}');
  assert.equal(badAction.ok && badAction.action, null);

  const emptyPrompt = parseVisionOutput('{"action":{"label":"叉腰","prompt":"  "},"items":[]}');
  assert.equal(emptyPrompt.ok && emptyPrompt.action, null);

  const labelFallback = parseVisionOutput('{"action":{"label":"","prompt":"hand on hip"},"items":[]}');
  assert.deepEqual(labelFallback.ok && labelFallback.action, { label: '照片动作', prompt: 'hand on hip' });

  const long = parseVisionOutput(
    JSON.stringify({ action: { label: '一'.repeat(30), prompt: 'a'.repeat(260) }, items: [] }),
  );
  assert.equal(long.ok, true);
  assert.equal(long.ok && long.action?.label.length, 20);
  assert.equal(long.ok && long.action?.prompt.length, 200);
});

test('parseVisionOutput extracts the legwear check and tolerates missing or malformed values', () => {
  const parsed = parseVisionOutput(
    JSON.stringify({
      legwearCheck: { legsVisible: true, hosiery: ' Tights ', evidence: ' even sheen ' },
      items: [],
    }),
  );
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.ok && parsed.legwearCheck, {
    legsVisible: true,
    hosiery: 'tights',
    evidence: 'even sheen',
  });

  const missing = parseVisionOutput('{"items":[]}');
  assert.equal(missing.ok && missing.legwearCheck, undefined);

  const malformed = parseVisionOutput('{"legwearCheck":"tights","items":[]}');
  assert.equal(malformed.ok && malformed.legwearCheck, undefined);

  assert.deepEqual(parseLegwearCheck({ legsVisible: false, hosiery: 7 }), { legsVisible: false });
  assert.equal(parseLegwearCheck(null), undefined);
});

test('legwearAuditWarnings warns only when hosiery is judged present but no legwear candidate exists', () => {
  const candidates = [{ category: 'bottoms' as const }];
  assert.deepEqual(legwearAuditWarnings({ legsVisible: true, hosiery: 'tights' }, candidates), [
    '识别提示：模型判断腿部穿着连裤袜，但没有列为单品，请核对是否漏了袜类',
  ]);
  assert.deepEqual(legwearAuditWarnings({ legsVisible: true, hosiery: 'tights' }, [{ category: 'socks' }]), []);
  assert.deepEqual(legwearAuditWarnings({ legsVisible: true, hosiery: 'none' }, candidates), []);
  assert.deepEqual(legwearAuditWarnings({ legsVisible: false, hosiery: 'tights' }, candidates), []);
  assert.deepEqual(legwearAuditWarnings({ legsVisible: true, hosiery: 'not-a-subcategory' }, candidates), []);
  assert.deepEqual(legwearAuditWarnings(undefined, candidates), []);
});

test('resolveBbox converts normalized coordinates to pixels with padding and bounds', () => {
  // 1000x2000 图，bbox 覆盖像素 [100,400]-[300,800]：宽 200 高 400，外扩 6% → 宽 224 高 448。
  assert.deepEqual(resolveBbox([100, 200, 300, 400], 1000, 2000), {
    left: 88,
    top: 376,
    width: 224,
    height: 448,
  });
  // 反序坐标先交换。
  assert.deepEqual(resolveBbox([300, 400, 100, 200], 1000, 2000), {
    left: 88,
    top: 376,
    width: 224,
    height: 448,
  });
  // 越界坐标 clamp 后贴边时向内平移。
  assert.deepEqual(resolveBbox([900, 900, 1200, 1200], 1000, 2000), {
    left: 888,
    top: 1776,
    width: 112,
    height: 224,
  });
  // 极小区域扩到最小尺寸（≥48px）。
  const tiny = resolveBbox([500, 500, 500, 500], 1000, 1000);
  assert.ok(tiny);
  assert.ok(tiny.width >= 48 && tiny.height >= 48);
  assert.ok(tiny.left >= 0 && tiny.top >= 0);
  assert.ok(tiny.left + tiny.width <= 1000 && tiny.top + tiny.height <= 1000);

  assert.equal(resolveBbox([1, 2, 3], 1000, 1000), undefined);
  assert.equal(resolveBbox(['a', 1, 2, 3], 1000, 1000), undefined);
  assert.equal(resolveBbox([Number.NaN, 0, 1, 1], 1000, 1000), undefined);
  assert.equal(resolveBbox(null, 1000, 1000), undefined);
});

test('planVisionCandidates maps subcategories, trims colors and crops only when multiple items exist', () => {
  const multi = planVisionCandidates(
    [
      { subcategory: 'tshirt', color: ' 白色 ', bbox: [100, 200, 300, 400] },
      { subcategory: 'unknown-id', color: 'x'.repeat(60), bbox: [10, 10, 20, 20] },
      { subcategory: 'jeans', color: '蓝色', bbox: 'bad' },
    ],
    1000,
    2000,
  );
  assert.equal(multi.cropped, true);
  assert.equal(multi.candidates.length, 2);
  assert.deepEqual(multi.candidates[0], {
    subcategory: 'tshirt',
    category: 'tops',
    color: '白色',
    rect: { left: 88, top: 376, width: 224, height: 448 },
  });
  assert.equal(multi.candidates[1]!.subcategory, null);
  assert.equal(multi.candidates[1]!.category, null);
  assert.equal(multi.candidates[1]!.color.length, 40);
  assert.equal(multi.warnings.length, 1);
  assert.match(multi.warnings[0]!, /1 件单品的裁剪区域无效/);

  // 只有 1 件：不裁剪，直接用整张图（即使 bbox 缺失）。
  const single = planVisionCandidates([{ subcategory: 'dress', color: '黑色' }], 1000, 2000);
  assert.equal(single.cropped, false);
  assert.deepEqual(single.candidates, [{ subcategory: 'dress', category: 'dresses', color: '黑色', rect: null }]);

  // 超过 10 件截断并提示。
  const many = Array.from({ length: 12 }, (_, index) => ({
    subcategory: 'tshirt',
    color: '白色',
    bbox: [index * 10, index * 10, index * 10 + 100, index * 10 + 100],
  }));
  const capped = planVisionCandidates(many, 1000, 1000);
  assert.equal(capped.candidates.length, 10);
  assert.match(capped.warnings.join('\n'), /只保留前 10 件/);

  // 多件但全部没有有效 bbox：空候选。
  const noneValid = planVisionCandidates(
    [
      { subcategory: 'tshirt', color: '白色', bbox: 'x' },
      { subcategory: 'jeans', color: '蓝色' },
    ],
    1000,
    1000,
  );
  assert.deepEqual(noneValid.candidates, []);
  assert.match(noneValid.warnings.join('\n'), /没有识别到有效的单品位置/);

  assert.deepEqual(planVisionCandidates([], 1000, 1000).candidates, []);
});

test('vision prompt asks for occluded inner layers and real fit attributes', () => {
  const prompt = buildVisionPrompt();
  assert.match(prompt, /an inner garment that is mostly covered by another garment is still a separate item/);
  assert.match(prompt, /Never give it the subcategory of the garment covering it/);
  assert.match(prompt, /draw the box tight around the visible parts that identify it/);
  assert.match(prompt, /Omit any attribute you cannot see; never guess typical proportions/);
  assert.match(prompt, /"occluded":true/);
  assert.match(prompt, /"visibleParts":\["collar","cuff"\]/);
  // AI 给出当前观察层，以及可编辑的“可穿层次”能力建议（含示例）。
  assert.match(prompt, /"layer": only for tops and outerwear: 0 for an inner\/base layer/);
  assert.match(prompt, /"layers": an editable suggestion of every layer this garment could plausibly be worn in/);
  assert.match(prompt, /cardigan, overshirt, shirt-jacket or lightweight jacket \[1, 2\]/);
  assert.match(prompt, /Only output "layers" for tops and outerwear/);
  assert.match(prompt, /"layer":2,"layers":\[1,2\]/);
  assert.match(prompt, /include the observed layer if you gave one/);
  // 肉色丝袜识别规则、袜类细分、袜类专属属性和示例。
  assert.match(prompt, /sheer, nude or skin-toned stockings, pantyhose and tights \(肉色丝袜, 裸色丝袜, 连裤袜\)/);
  assert.match(prompt, /Never omit them as body/);
  assert.match(prompt, /Bare legs with no sheen, seam, waistband or colour difference are skin and must NOT be listed as legwear/);
  assert.match(prompt, /stockings \(丝袜 \/ stockings\), tights \(连裤袜 \/ tights\)/);
  assert.match(prompt, /"sockLength".*"sockSheerness".*"sockStyle"/);
  assert.match(prompt, /"sockLength":"waist","sockSheerness":"sheer","sockStyle":"plain"/);
  assert.match(prompt, /Shoes, hats, bags, glasses and jewelry have no shape attributes/);
});

test('vision prompt requires a legwear audit and shows legwear in the output example', () => {
  const prompt = buildVisionPrompt();
  assert.match(prompt, /LEGWEAR AUDIT — required before you answer/);
  assert.match(
    prompt,
    /top-level "legwearCheck" object: \{"legsVisible": true or false, "hosiery": "none" or the subcategory id of the legwear you see/,
  );
  assert.match(
    prompt,
    /judge by sheen, evenness of tone, a waistband, a reinforced toe seam or a fabric edge above the shoe, not by colour contrast alone/,
  );
  assert.match(prompt, /use 肉色 or 裸色 for skin-toned hosiery/);
  assert.match(prompt, /FINAL CHECK before writing the JSON/);
  assert.match(prompt, /"legwearCheck":\{"legsVisible":true,"hosiery":"tights"/);
  assert.match(
    prompt,
    /"subcategory":"tights","color":"肉色","bbox":\[320,600,680,960\],"garmentAttributes":\{"sockLength":"waist","sockSheerness":"sheer","sockStyle":"plain"\}/,
  );
});

test('vision prompt asks for scarf and tie size attributes only within their groups', () => {
  const prompt = buildVisionPrompt();
  assert.match(
    prompt,
    /For items in the 围巾 group only: "scarfLength" \(where the hanging ends reach when the scarf hangs freely around the neck\), one of "neck", "chest", "waist", "hip", "knee", "ankle", "floor"; "scarfWidth" \(the width of the fabric\), one of "narrow", "medium", "wide", "oversized"/,
  );
  assert.match(
    prompt,
    /For items in the 领带 group only: "tieWidth" \(the width of the blade\), one of "skinny", "standard", "wide"; "tieLength" \(where the tip ends when the knot sits at the collar\), one of "short", "standard", "long"/,
  );
  assert.match(prompt, /Never output scarfLength or scarfWidth for items outside the 围巾 group, and never output tieWidth or tieLength for items outside the 领带 group/);
  assert.match(prompt, /sockStyle, scarfLength, scarfWidth, tieWidth and tieLength when that part of the garment is clearly visible enough to judge/);
  assert.match(
    prompt,
    /if the scarf is knotted, tucked, covered or cut off by the frame, omit "scarfLength"; if the tie tip is hidden or cut off by the frame, omit "tieLength"/,
  );
  assert.match(prompt, /Width can be given whenever the fabric or blade is clearly visible/);
});

test('vision prompt requires strong evidence for occluded outerwear and bottoms and records the occluder', () => {
  const prompt = buildVisionPrompt();
  // 外套/下装的严格品类列表从品类表动态生成。
  assert.match(
    prompt,
    /Outerwear and bottoms are large items — outerwear \(外套\), jeans \(牛仔裤\), casual-pants \(休闲裤\), slacks \(西裤\), skirt \(半身裙\)/,
  );
  assert.match(prompt, /a scarf, shawl, tie, bag strap or long hair can cover parts of an upper-body or lower-body garment/);
  assert.match(prompt, /Never assume a hidden jacket, coat, trousers or skirt is there just because an accessory covers the area/);
  assert.match(prompt, /list one with "occluded": true only when you clearly see its own construction/);
  assert.match(prompt, /If you can see no such evidence of that garment, do not list it at all/);
  assert.match(prompt, /Never do this for outerwear or bottoms: list them only with "occlusionConfidence":"strong", otherwise leave them out/);
  assert.match(prompt, /"occlusionConfidence": "strong" or "weak"/);
  assert.match(prompt, /"occludedBy": the subcategory id of the item covering it/);
  assert.match(prompt, /tie \(领带 \/ tie\)/);
  assert.match(prompt, /"occlusionConfidence":"strong","occludedBy":"scarf"/);
  assert.match(prompt, /"occlusionConfidence":"weak","occludedBy":"outerwear"/);
});

test('planVisionCandidates drops weakly occluded outerwear and bottoms and keeps strong evidence', () => {
  const dropped = planVisionCandidates(
    [
      {
        subcategory: 'outerwear',
        color: '黑色',
        bbox: [100, 100, 900, 700],
        garmentAttributes: { occluded: true, occludedBy: 'scarf', occlusionConfidence: 'weak' },
      },
      {
        subcategory: 'jeans',
        color: '蓝色',
        bbox: [100, 500, 900, 900],
        garmentAttributes: { occluded: true, occludedBy: 'tie' },
      },
    ],
    1000,
    1000,
  );
  assert.deepEqual(dropped.candidates, []);
  assert.match(dropped.warnings.join('\n'), /已跳过一件被遮挡的黑色外套：可见特征不足，无法确认款式/);
  assert.match(dropped.warnings.join('\n'), /已跳过一件被遮挡的蓝色牛仔裤：可见特征不足，无法确认款式/);

  const kept = planVisionCandidates(
    [
      {
        subcategory: 'outerwear',
        color: '藏青',
        bbox: [100, 100, 900, 700],
        garmentAttributes: {
          occluded: true,
          occludedBy: 'scarf',
          occlusionConfidence: 'strong',
          visibleParts: ['collar', 'sleeve'],
        },
      },
      {
        subcategory: 'shirt',
        color: '白色',
        bbox: [300, 150, 500, 250],
        garmentAttributes: { occluded: true, occlusionConfidence: 'weak', visibleParts: ['collar'] },
      },
    ],
    1000,
    1000,
  );
  assert.equal(kept.candidates.length, 2);
  assert.deepEqual(kept.candidates[0]!.garmentAttributes, {
    occluded: true,
    occludedBy: 'scarf',
    occlusionConfidence: 'strong',
    visibleParts: ['collar', 'sleeve'],
  });
  assert.equal(kept.candidates[1]!.garmentAttributes?.occluded, true);

  // 未标遮挡的外套不受影响；未知或指向自己的遮挡物被清掉。
  const clean = planVisionCandidates(
    [
      {
        subcategory: 'outerwear',
        color: '黑色',
        bbox: [100, 100, 900, 700],
        garmentAttributes: { occluded: true, occlusionConfidence: 'strong', occludedBy: 'unicorn' },
      },
    ],
    1000,
    1000,
  );
  assert.equal(clean.candidates.length, 1);
  assert.equal(clean.candidates[0]!.garmentAttributes?.occludedBy, undefined);

  const selfRef = planVisionCandidates(
    [
      {
        subcategory: 'jeans',
        color: '蓝色',
        bbox: [100, 500, 900, 900],
        garmentAttributes: { occluded: true, occlusionConfidence: 'strong', occludedBy: 'jeans' },
      },
    ],
    1000,
    1000,
  );
  assert.equal(selfRef.candidates[0]!.garmentAttributes?.occludedBy, undefined);

  const visible = planVisionCandidates(
    [
      {
        subcategory: 'jeans',
        color: '蓝色',
        bbox: [100, 500, 900, 900],
        garmentAttributes: { fit: 'straight' },
      },
    ],
    1000,
    1000,
  );
  assert.equal(visible.candidates.length, 1);
});

test('planVisionCandidates keeps candidate numbering after dropping weak occluded outerwear', () => {
  const remaining = planVisionCandidates(
    [
      {
        subcategory: 'outerwear',
        color: '黑色',
        bbox: [100, 100, 900, 700],
        garmentAttributes: { occluded: true, occlusionConfidence: 'weak' },
      },
      { subcategory: 'knit', color: '米色', bbox: [100, 100, 900, 700] },
    ],
    1000,
    1000,
  );
  assert.equal(remaining.candidates.length, 1);
  assert.equal(remaining.candidates[0]!.rect, null);
  assert.equal(remaining.cropped, false);

  const numbered = planVisionCandidates(
    [
      {
        subcategory: 'outerwear',
        color: '黑色',
        bbox: [100, 100, 900, 700],
        garmentAttributes: { occluded: true, occlusionConfidence: 'weak' },
      },
      { subcategory: 'knit', color: '米色', bbox: [100, 100, 900, 700], garmentAttributes: { layer: 2 } },
      { subcategory: 'shirt', color: '白色', bbox: [300, 150, 500, 250], garmentAttributes: { layer: 2 } },
    ],
    1000,
    1000,
  );
  assert.equal(numbered.candidates.length, 2);
  assert.match(numbered.warnings.join('\n'), /第 1 件和第 2 件区域重叠但都没有标记被遮挡/);
});

test('planVisionCandidates filters attributes by the resolved category', () => {
  const plan = planVisionCandidates(
    [
      {
        subcategory: 'tights',
        color: '肉色',
        bbox: [300, 400, 700, 900],
        garmentAttributes: {
          sockLength: 'waist',
          sockSheerness: 'sheer',
          sockStyle: 'plain',
          fit: 'loose',
          sleeveLength: 'long',
        },
      },
      {
        subcategory: 'cap',
        color: '黑色',
        bbox: [100, 50, 300, 200],
        garmentAttributes: { fit: 'loose', sockLength: 'ankle' },
      },
      {
        subcategory: 'scarf',
        color: '灰色',
        bbox: [300, 100, 700, 500],
        garmentAttributes: { scarfLength: 'knee', scarfWidth: 'wide', fit: 'loose', tieWidth: 'wide' },
      },
      {
        subcategory: 'tie',
        color: '藏青',
        bbox: [400, 100, 600, 400],
        garmentAttributes: { tieWidth: 'skinny', tieLength: 'long', sockLength: 'ankle', scarfLength: 'hip' },
      },
    ],
    1000,
    1000,
  );
  assert.equal(plan.candidates.length, 4);
  assert.deepEqual(plan.candidates[0]!.garmentAttributes, {
    sockLength: 'waist',
    sockSheerness: 'sheer',
    sockStyle: 'plain',
  });
  // 帽子没有版型字段：不适用字段全部丢掉，属性变空。
  assert.equal(plan.candidates[1]!.garmentAttributes, undefined);
  // 围巾只保留围巾尺寸，领带只保留领带尺寸。
  assert.deepEqual(plan.candidates[2]!.garmentAttributes, { scarfLength: 'knee', scarfWidth: 'wide' });
  assert.deepEqual(plan.candidates[3]!.garmentAttributes, { tieWidth: 'skinny', tieLength: 'long' });
});

test('planVisionCandidates keeps suggested layer capability', () => {
  const plan = planVisionCandidates(
    [
      {
        subcategory: 'knit',
        color: '米色',
        bbox: [100, 100, 900, 700],
        garmentAttributes: { layer: 2, layers: [2, 1, 2], fit: 'loose' },
      },
    ],
    1000,
    1000,
  );
  assert.deepEqual(plan.candidates[0]!.garmentAttributes, {
    layer: 2,
    layers: [1, 2],
    fit: 'loose',
  });
});

test('planVisionCandidates keeps valid attributes and warns about overlapping layers', () => {
  const plan = planVisionCandidates(
    [
      {
        subcategory: 'knit',
        color: '米色',
        bbox: [100, 100, 900, 700],
        garmentAttributes: { layer: 2, fit: 'loose', silhouette: 'boxy', junk: 'x' },
      },
      {
        subcategory: 'shirt',
        color: '白色',
        bbox: [300, 150, 500, 250],
        garmentAttributes: { layer: 0, occluded: true, visibleParts: ['collar', 'cuff', 'bogus'], reconstructed: true },
      },
    ],
    1000,
    1000,
  );
  assert.equal(plan.candidates.length, 2);
  assert.deepEqual(plan.candidates[0]!.garmentAttributes, { layer: 2, fit: 'loose', silhouette: 'boxy' });
  assert.deepEqual(plan.candidates[1]!.garmentAttributes, {
    layer: 0,
    occluded: true,
    visibleParts: ['collar', 'cuff'],
  });
  assert.match(plan.warnings.join('\n'), /第 1 件和第 2 件区域重叠，疑似叠穿/);

  // 两个上装重叠但都没标遮挡：提示可能漏了内搭。
  const missed = planVisionCandidates(
    [
      { subcategory: 'knit', color: '米色', bbox: [100, 100, 900, 700], garmentAttributes: { layer: 2 } },
      { subcategory: 'shirt', color: '白色', bbox: [300, 150, 500, 250], garmentAttributes: { layer: 2 } },
    ],
    1000,
    1000,
  );
  assert.match(missed.warnings.join('\n'), /可能漏了一件内搭/);

  // 被遮挡且与外层同品类：提示品类可能认错。
  const sameKind = planVisionCandidates(
    [
      { subcategory: 'knit', color: '米色', bbox: [100, 100, 900, 700], garmentAttributes: { layer: 2 } },
      { subcategory: 'knit', color: '白色', bbox: [300, 150, 500, 250], garmentAttributes: { occluded: true } },
    ],
    1000,
    1000,
  );
  assert.match(sameKind.warnings.join('\n'), /被遮挡的内搭可能被认成了外层/);

  // 不重叠的两件不产生叠穿警告。
  const separate = planVisionCandidates(
    [
      { subcategory: 'knit', color: '米色', bbox: [50, 50, 450, 450], garmentAttributes: { layer: 2 } },
      { subcategory: 'jeans', color: '蓝色', bbox: [550, 500, 950, 950] },
    ],
    1000,
    1000,
  );
  assert.equal(separate.warnings.length, 0);
});

test('cropCandidate extracts the requested region and caps the long edge at 1024', async () => {
  const image = await flatJpeg(2000, 3000);
  const cropped = await cropCandidate(image, { left: 100, top: 200, width: 400, height: 600 });
  const meta = await sharp(cropped).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.ok(Math.max(meta.width ?? 0, meta.height ?? 0) <= 1024);
  // 2:3 的裁剪比例保持。
  assert.ok(Math.abs((meta.width ?? 0) / (meta.height ?? 1) - 400 / 600) < 0.02);
});

test('vision parse refuses to run without a vision model and never reserves quota', async () => {
  const config = makeConfig();
  config.relay.visionModel = undefined;
  let reserved = false;
  await assert.rejects(
    () =>
      runWardrobeVisionParse({
        image: Buffer.from('x'),
        config,
        recorder: {
          reserve: () => {
            reserved = true;
          },
          settle: () => {},
        },
      }),
    (error: unknown) => error instanceof RunBlockedError && error.status === 409,
  );
  assert.equal(reserved, false);
});

test('vision parse succeeds, crops candidates, records the run and sanitizes the request snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-parse-'));
  try {
    const ledger: WardrobeRunRecord[] = [];
    let seenBody: Record<string, unknown> | undefined;
    const outcome = await runWardrobeVisionParse({
      image: await flatJpeg(1000, 1500),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      execute: async (_config, body): Promise<ChatCompletionResult> => {
        seenBody = body;
        return {
          status: 'succeeded',
          providerTaskId: 'chat-1',
          totalLatencyMs: 20,
          content: JSON.stringify({
            action: { label: '侧身叉腰', prompt: 'standing with right hand on hip, looking at the camera' },
            items: [
              { subcategory: 'tshirt', color: '白色', bbox: [100, 100, 500, 400] },
              { subcategory: 'jeans', color: '蓝色', bbox: [100, 400, 500, 900] },
            ],
          }),
          usage: { total_tokens: 500 },
        };
      },
    });

    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.kind, 'vision');
    assert.equal(outcome.record.model, 'gemini-2.5-flash');
    assert.equal(outcome.record.itemCount, 2);
    assert.equal(outcome.record.estimatedCostCny, 0.05);
    assert.equal(outcome.record.estimatedSummary, '视觉识别 2 件 · gemini-2.5-flash');
    assert.equal(outcome.candidates.length, 2);
    assert.deepEqual(outcome.action, {
      label: '侧身叉腰',
      prompt: 'standing with right hand on hip, looking at the camera',
    });
    assert.equal(outcome.candidates[0]!.cropped, true);
    assert.equal(outcome.candidates[0]!.subcategory, 'tshirt');
    assert.ok(outcome.candidates[0]!.image.length > 0);
    assert.equal(ledger.length, 1);
    assert.equal(seenBody?.model, 'gemini-2.5-flash');

    const runDir = join(dir, outcome.record.runId);
    assert.ok(existsSync(join(runDir, 'request.json')));
    assert.ok(existsSync(join(runDir, 'response.json')));
    assert.ok(existsSync(join(runDir, 'summary.json')));
    const request = readFileSync(join(runDir, 'request.json'), 'utf8');
    assert.doesNotMatch(request, /base64,[A-Za-z0-9+/]{40}/);
    assert.match(request, /<.* bytes>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision parse uses the whole photo for a single item and records invalid model output as failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-single-'));
  try {
    const single = await runWardrobeVisionParse({
      image: await flatJpeg(600, 800),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: '{"items":[{"subcategory":"dress","color":"红色","bbox":[1,1,999,999]}]}',
      }),
    });
    assert.equal(single.record.status, 'succeeded');
    assert.equal(single.action, null);
    assert.equal(single.candidates.length, 1);
    assert.equal(single.candidates[0]!.cropped, false);
    const meta = await sharp(single.candidates[0]!.image).metadata();
    assert.equal(meta.width, 600);
    assert.equal(meta.height, 800);

    const bad = await runWardrobeVisionParse({
      image: await flatJpeg(600, 800),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: 'sorry, I cannot help with that',
      }),
    });
    assert.equal(bad.record.status, 'failed');
    assert.match(bad.record.error ?? '', /JSON/);
    assert.deepEqual(bad.candidates, []);
    assert.equal(bad.action, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision parse reserves quota before calling the model and settles failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-quota-'));
  try {
    const image = await flatJpeg(600, 800);
    const reservations: RunReservation[] = [];
    const settled: WardrobeRunRecord[] = [];
    const recorder = {
      reserve: (input: RunReservation) => {
        reservations.push(input);
        throw new QuotaExceededError('本月额度不足');
      },
      settle: (record: RunRecord | PoseRunRecord | WardrobeRunRecord) =>
        settled.push(record as WardrobeRunRecord),
    };
    let called = false;
    await assert.rejects(
      () =>
        runWardrobeVisionParse({
          image,
          config: makeConfig(),
          runsDir: dir,
          recorder,
          execute: async () => {
            called = true;
            return { status: 'failed', totalLatencyMs: 1, error: 'nope' };
          },
        }),
      (error: unknown) => error instanceof QuotaExceededError,
    );
    assert.equal(called, false);
    assert.equal(settled.length, 0);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0]!.kind, 'vision');
    assert.equal(reservations[0]!.model, 'gemini-2.5-flash');
    assert.equal(reservations[0]!.estimatedCostCny, 0.05);

    // 模型调用失败也结算（费用已发生）。
    const failed = await runWardrobeVisionParse({
      image,
      config: makeConfig(),
      runsDir: dir,
      recorder: { reserve: () => {}, settle: (record) => settled.push(record as WardrobeRunRecord) },
      execute: async () => ({ status: 'failed', totalLatencyMs: 1, error: 'upstream exploded' }),
    });
    assert.equal(failed.record.status, 'failed');
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.status, 'failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision parse retries once without response_format when the relay rejects it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-retry-'));
  try {
    const bodies: Array<Record<string, unknown>> = [];
    const outcome = await runWardrobeVisionParse({
      image: await flatJpeg(600, 800),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (_config, body): Promise<ChatCompletionResult> => {
        bodies.push(body);
        if (bodies.length === 1) {
          return {
            status: 'failed',
            totalLatencyMs: 1,
            error: '视觉模型请求失败 HTTP 400: message=response_format is not supported',
          };
        }
        return {
          status: 'succeeded',
          totalLatencyMs: 5,
          content: '{"items":[{"subcategory":"tshirt","color":"白色","bbox":[0,0,1000,1000]}]}',
        };
      },
    });
    assert.equal(bodies.length, 2);
    assert.ok('response_format' in bodies[0]!);
    assert.equal('response_format' in bodies[1]!, false);
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.candidates.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision prompt handles socks layered over hosiery and keeps both candidates', () => {
  const prompt = buildVisionPrompt();
  assert.match(prompt, /socks can be worn over stockings, pantyhose or tights/);
  assert.match(prompt, /list BOTH as separate items in the 袜子 group/);
  assert.match(prompt, /Never merge them into one item, and never omit the inner hosiery/);
  assert.match(prompt, /肉色连裤袜 with 白色短袜 worn over them/);

  // 丝袜 + 外套短袜的候选即使 bbox 重叠也都保留。
  const planned = planVisionCandidates(
    [
      {
        subcategory: 'tights',
        color: '肉色',
        bbox: [300, 400, 700, 900],
        garmentAttributes: { sockLength: 'waist', sockSheerness: 'sheer', sockStyle: 'plain' },
      },
      {
        subcategory: 'socks',
        color: '白色',
        bbox: [330, 780, 670, 920],
        garmentAttributes: { sockLength: 'ankle', sockSheerness: 'opaque', sockStyle: 'plain' },
      },
    ],
    1000,
    1000,
  );
  assert.equal(planned.candidates.length, 2);
  assert.deepEqual(planned.candidates.map((candidate) => candidate.subcategory), ['tights', 'socks']);
  assert.equal(planned.candidates[0]!.category, 'socks');
  assert.equal(planned.candidates[1]!.category, 'socks');
});

test('vision parse warns when the legwear check reports hosiery that was not listed as an item', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-legwear-'));
  try {
    const run = async (payload: unknown) =>
      runWardrobeVisionParse({
        image: await flatJpeg(600, 800),
        config: makeConfig(),
        runsDir: dir,
        recordLedger: () => {},
        execute: async (): Promise<ChatCompletionResult> => ({
          status: 'succeeded',
          totalLatencyMs: 5,
          content: JSON.stringify(payload),
        }),
      });

    const missed = await run({
      legwearCheck: { legsVisible: true, hosiery: 'tights', evidence: 'even sheen above the shoes' },
      items: [{ subcategory: 'dress', color: '黑色', bbox: [100, 100, 900, 900] }],
    });
    assert.equal(missed.record.status, 'succeeded');
    assert.match(missed.warnings.join('\n'), /模型判断腿部穿着连裤袜，但没有列为单品/);

    const listed = await run({
      legwearCheck: { legsVisible: true, hosiery: 'tights', evidence: 'even sheen above the shoes' },
      items: [
        { subcategory: 'dress', color: '黑色', bbox: [100, 100, 900, 600] },
        {
          subcategory: 'tights',
          color: '肉色',
          bbox: [200, 600, 800, 950],
          garmentAttributes: { sockLength: 'waist', sockSheerness: 'sheer', sockStyle: 'plain' },
        },
      ],
    });
    assert.doesNotMatch(listed.warnings.join('\n'), /模型判断腿部穿着/);

    const bare = await run({
      legwearCheck: { legsVisible: true, hosiery: 'none' },
      items: [{ subcategory: 'dress', color: '黑色', bbox: [100, 100, 900, 900] }],
    });
    assert.doesNotMatch(bare.warnings.join('\n'), /模型判断腿部穿着/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

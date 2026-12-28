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
  assertVisionReady,
  buildVisionPrompt,
  costumeLegsBare,
  cropCandidate,
  legwearAuditWarnings,
  parseLegwearCheck,
  parseVisionAction,
  parseVisionOutput,
  parseVisionSubject,
  planVisionCandidates,
  resolveBbox,
  resolvePoseReferenceRect,
  runVisionRecognition,
  runWardrobeVisionParse,
  VisionCandidateStreamPlanner,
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
  // 动作提示词要带细节和表情：字数/字符上限、左右明确、看不清不猜。
  assert.match(prompt, /pose, facial expression and prop interaction/i);
  assert.match(prompt, /never more than 500 characters/i);
  assert.match(prompt, /which leg carries the weight/i);
  assert.match(prompt, /wrist or finger gesture/i);
  assert.match(prompt, /viewer's left\/right/i);
  assert.match(prompt, /never guess/i);
  assert.match(prompt, /whether they smile/i);
  // 道具：识别动作实际用到的道具，只点名 props 里的道具，带中文标签、英文描述和 bbox。
  assert.match(prompt, /"props": an array of the inanimate, non-wearable objects/);
  assert.match(prompt, /At most 3 props/);
  assert.match(prompt, /name only props listed in "props", and name every prop listed in "props" in "prompt"/);
  assert.match(prompt, /every prop in "action"\."props" is named in "action"\."prompt"/);
  assert.match(prompt, /use \[\] when there are none/);
  const exampleAction = /"action":\{"label":"[^"]+","prompt":"([^"]+)","props":\[/.exec(prompt);
  assert.ok(exampleAction, '示例里应有带动作描述和道具的 action');
  assert.ok(exampleAction[1]!.length <= 500, `示例 action.prompt 超过 500 字符：${exampleAction[1]!.length}`);
  assert.match(exampleAction[1]!, /smile/i);
  assert.match(prompt, /"props":\[\{"label":"木椅","description":"[^"]+","bbox":\[/);
  // 整套造型：认不出普通单品的戏服 / Cosplay 归到 costume，整件作为一条，不拆件，包含配饰和假发，包和眼镜单独列。
  assert.match(prompt, /subcategory "costume"/);
  assert.match(prompt, /ONE item with subcategory "costume"/);
  assert.match(prompt, /整套造型/);
  assert.match(prompt, /the wig or hairstyle shown/);
  assert.match(prompt, /never discard a wig/);
  assert.match(prompt, /Do NOT include bags or glasses in the costume/);
  // 整套造型是整身 look：bbox 从头发/头饰到鞋底，且不输出单件版型字段。
  assert.match(prompt, /one bbox around the whole look, from the top of the headwear or hair down to the soles of the shoes/);
  assert.match(prompt, /Never output fit, silhouette, hemLandmark, sleeveLength, cuffLandmark or drape for a costume/);
  assert.doesNotMatch(prompt, /For tops, outerwear, dresses, costume and bottoms only/);
  assert.doesNotMatch(prompt, /For tops, outerwear, dresses and costume only/);
  // 整套造型有专门的详细规则段：cosplay 一律整套（含普通单品组成的 cosplay），逐项核对部件，光腿不判袜类。
  assert.match(prompt, /COSTUME LOOKS \(整套造型 — 戏服 \/ Cosplay\)/);
  assert.match(prompt, /A cosplay look is one costume even when its pieces look like ordinary garments/);
  assert.match(prompt, /JK \/ school-uniform cosplay, a maid costume/);
  assert.match(prompt, /jewelry \(earrings, necklace, bracelet, ring, brooch\)/);
  assert.match(prompt, /never omit visible jewelry or a visible wig/);
  assert.match(prompt, /never add socks, stockings, tights, leg accessories, gloves, headwear, jewelry or any other piece that is not in the photo/);
  assert.match(prompt, /shoes or boots, leg accessories \(garter belts, garters, leg rings, thigh straps, ankle chains or anklets\), gloves/);
  assert.match(prompt, /the bbox must start above the top of the wig, headpiece or hair — never at the neck or shoulders/);
  assert.match(prompt, /Handheld props such as weapons, wands, staffs, brooms, plush toys or signs are not wearable/);
  assert.match(prompt, /A costume photo without a person \(on a hanger, on a mannequin or laid flat, subject type "garment"\) is also ONE costume item/);
  // 整套造型也如实报告腿部袜类：裸腿写 none，造型自带袜类写袜子细分 id，两种情况都不单独列袜类单品。
  assert.match(prompt, /For a costume look still report "legwearCheck" honestly/);
  assert.match(prompt, /Set "hosiery" to "none" when the legs are bare skin;/);
  assert.match(prompt, /when the costume visibly includes worn socks, stockings or tights on the legs, using the same strong and supporting cues as the LEGWEAR AUDIT below/);
  assert.match(prompt, /For a costume look only, bare, smooth, shiny, even-toned, hairless, retouched or body-painted legs are bare skin — do not judge them as legwear in a costume look/);
  assert.match(prompt, /This costume bare-leg rule never applies to an ordinary outfit: ordinary outfits with skin-toned hosiery or 光腿神器 follow the LEGWEAR AUDIT and report and list them as legwear/);
  assert.match(prompt, /Example for a cosplay look that visibly includes stockings/);
  assert.match(prompt, /Never output sockLength, sockSheerness, sockStyle, heelHeight or bootShaftHeight for a costume either/);
  assert.match(prompt, /\(6\) a costume look lists exactly one "costume" item and no separate legwear, shoe, hat, headwear, jewelry, hair accessory, scarf, tie, glove or clothing item/);
  assert.doesNotMatch(prompt, /unless the whole look is listed as one "costume" item/);
  // 假发：独立品类，整套造型里可见的真假发另列一件 wig；自然头发永远不算假发。
  assert.match(prompt, /WIGS \(假发\) — a visible wig is a wearable item and gets its own item with subcategory "wig"/);
  assert.match(prompt, /Natural hair growing from the person's scalp is never a wig/);
  assert.match(prompt, /if you cannot tell whether the hair is a wig or natural hair, do not list a wig/);
  assert.match(prompt, /In a COSTUME LOOK, still list the costume exactly as described above, and ALSO list its visible real wig as a separate "wig" item/);
  assert.match(prompt, /This duplication is intended: the costume keeps its own wig\/hairstyle/);
  assert.match(prompt, /The costume bbox must still start above the top of the wig and include the hair in the costume crop; the "wig" item has its own tight bbox around only the wig/);
  assert.match(prompt, /A wig alone does not make an everyday outfit a costume/);
  assert.match(prompt, /For a standalone wig photo \(subject type "garment" — on a wig stand, a mannequin head or laid flat\), list one "wig" item/);
  assert.match(prompt, /List at most one "wig" item/);
  assert.match(prompt, /"bbox" encloses that person from the top of the hair, wig or headwear down to the feet/);
  assert.match(prompt, /\(7\) a "wig" item appears only when a real wig is visible, never for natural hair, and its bbox covers only the wig/);
  assert.match(prompt, /Hair accessories that are attached to or part of a wig stay inside its "wig" item/);
  // 光腿 cos 造型示例：一条 costume + 一件独立 wig，hosiery 为 none，没有单独袜类/鞋；示例 JSON 可被正常解析。
  assert.match(
    prompt,
    /Example for a bare-legged cosplay look \(ONE costume item plus the separate wig item, bare legs are skin, "hosiery" is "none", no separate legwear or shoe items\)/,
  );
  const cosplayLine = prompt.split('\n').find((line) => line.startsWith('Example for a bare-legged cosplay look'));
  assert.ok(cosplayLine, '提示词里应有光腿 cos 造型示例');
  const cosplayJson = cosplayLine.slice(cosplayLine.indexOf('): ') + 3).replace(/\.$/, '');
  const cosplayParsed = parseVisionOutput(cosplayJson);
  assert.equal(cosplayParsed.ok, true);
  assert.deepEqual(
    cosplayParsed.ok && cosplayParsed.items.map((item) => (item as { subcategory?: string }).subcategory),
    ['costume', 'wig'],
  );
  // 独立假发单品照示例同样可解析。
  const wigLine = prompt.split('\n').find((line) => line.startsWith('Example for a standalone wig photo'));
  assert.ok(wigLine, '提示词里应有假发单品照示例');
  const wigParsed = parseVisionOutput(wigLine.slice(wigLine.indexOf('): ') + 3).replace(/\.$/, ''));
  assert.equal(wigParsed.ok, true);
  assert.match(wigLine, /"subcategory":"wig","color":"银色"/);
  assert.equal(cosplayParsed.ok && cosplayParsed.legwearCheck?.hosiery, 'none');
  assert.equal(cosplayParsed.ok && cosplayParsed.legwearCheck?.legsVisible, true);
  // 鞋组先按鞋面结构选鞋型，鞋跟高度单独记录。
  assert.match(prompt, /For the 鞋 group, classify by shoe construction first, not by heel height/);
  assert.match(prompt, /Use "heels" only when the construction is truly unclear/);
  assert.match(prompt, /"shoes" only when none of these fits/i);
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
    props: [],
  });

  const noAction = parseVisionOutput('{"items":[]}');
  assert.equal(noAction.ok && noAction.action, null);

  const badAction = parseVisionOutput('{"action":"hand on hip","items":[]}');
  assert.equal(badAction.ok && badAction.action, null);

  const emptyPrompt = parseVisionOutput('{"action":{"label":"叉腰","prompt":"  "},"items":[]}');
  assert.equal(emptyPrompt.ok && emptyPrompt.action, null);

  const labelFallback = parseVisionOutput('{"action":{"label":"","prompt":"hand on hip"},"items":[]}');
  assert.deepEqual(labelFallback.ok && labelFallback.action, { label: '照片动作', prompt: 'hand on hip', props: [] });

  const long = parseVisionOutput(
    JSON.stringify({ action: { label: '一'.repeat(30), prompt: 'a'.repeat(560) }, items: [] }),
  );
  assert.equal(long.ok, true);
  assert.equal(long.ok && long.action?.label.length, 20);
  assert.equal(long.ok && long.action?.prompt.length, 500);
});

test('parseVisionAction extracts props, tolerating missing, malformed and excessive values', () => {
  const withProps = parseVisionOutput(
    JSON.stringify({
      action: {
        label: '坐椅比耶',
        prompt: 'Sit on a wooden chair and make a V sign.',
        props: [
          { label: '  木椅 ', description: '  a plain   wooden chair ', bbox: [800, 980, 200, 500] },
          { label: '木椅', description: 'duplicate label' },
          { label: '', description: 'no label' },
          'not an object',
          { label: '书', description: 'a paperback book', bbox: [10, 20, 10, 40] },
          { label: '雨伞', description: 'a folded umbrella', bbox: [100, 100, 300, 600] },
          { label: '第四个道具', description: 'beyond the cap', bbox: [0, 0, 100, 100] },
        ],
      },
      items: [],
    }),
  );
  assert.equal(withProps.ok, true);
  assert.deepEqual(withProps.ok && withProps.action?.props, [
    // bbox 反序会被归一化。
    { label: '木椅', description: 'a plain wooden chair', bbox: [200, 500, 800, 980] },
    // 零面积 bbox 丢弃，但道具保留。
    { label: '书', description: 'a paperback book' },
    { label: '雨伞', description: 'a folded umbrella', bbox: [100, 100, 300, 600] },
  ]);
  assert.equal(withProps.ok && withProps.action?.props.length, 3);

  const truncated = parseVisionAction({
    label: '动作',
    prompt: 'standing',
    props: [{ label: '一二三四五六七八九十十一十二十三', description: 'a'.repeat(200) }],
  });
  assert.equal(truncated?.props[0]?.label.length, 12);
  assert.equal(truncated?.props[0]?.description.length, 120);

  const notArray = parseVisionAction({ label: '动作', prompt: 'standing', props: '椅子' });
  assert.deepEqual(notArray?.props, []);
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
  // 整套造型把袜类算在整套里，不提示漏袜类。
  assert.deepEqual(legwearAuditWarnings({ legsVisible: true, hosiery: 'tights' }, [{ category: 'costume', subcategory: 'costume' }]), []);
  assert.deepEqual(legwearAuditWarnings({ legsVisible: true, hosiery: 'none' }, candidates), []);
  assert.deepEqual(legwearAuditWarnings({ legsVisible: false, hosiery: 'tights' }, candidates), []);
  assert.deepEqual(legwearAuditWarnings({ legsVisible: true, hosiery: 'not-a-subcategory' }, candidates), []);
  assert.deepEqual(legwearAuditWarnings(undefined, candidates), []);
});

test('costumeLegsBare tells bare legs from worn legwear for costume looks', () => {
  const subject = { type: 'person' as const };
  assert.equal(costumeLegsBare({ legsVisible: true, hosiery: 'none' }, subject), true);
  assert.equal(costumeLegsBare({ legsVisible: true, hosiery: 'tights' }, subject), false);
  assert.equal(costumeLegsBare({ legsVisible: true, hosiery: 'knee-high-socks' }, subject), false);
  assert.equal(costumeLegsBare({ legsVisible: false, hosiery: 'none' }, subject), undefined);
  assert.equal(costumeLegsBare({ hosiery: 'none' }, { type: 'garment' }), undefined);
  assert.equal(costumeLegsBare({ legsVisible: true, hosiery: 'not-a-subcategory' }, subject), undefined);
  assert.equal(costumeLegsBare(undefined, subject), undefined);
});

test('planVisionCandidates carries legsBare onto costume candidates only', () => {
  const subject = { type: 'person' as const };
  const items = [
    { subcategory: 'costume', color: '白色', bbox: [70, 30, 930, 980] },
    { subcategory: 'wig', color: '银色', bbox: [300, 30, 700, 260] },
  ];
  const bare = planVisionCandidates(items, 1000, 1000, subject, { legsVisible: true, hosiery: 'none' });
  assert.deepEqual(bare.candidates.map((candidate) => candidate.legsBare), [true, undefined]);
  const hosiery = planVisionCandidates(items, 1000, 1000, subject, { legsVisible: true, hosiery: 'tights' });
  assert.deepEqual(hosiery.candidates.map((candidate) => candidate.legsBare), [false, undefined]);
  const unknown = planVisionCandidates(items, 1000, 1000, subject, { legsVisible: false, hosiery: 'none' });
  assert.deepEqual(unknown.candidates.map((candidate) => candidate.legsBare), [undefined, undefined]);
  // 普通穿搭候选不带 legsBare，即使腿部核查给了结论。
  const ordinary = planVisionCandidates(
    [{ subcategory: 'dress', color: '黑色', bbox: [10, 10, 90, 90] }],
    1000, 1000, subject, { legsVisible: true, hosiery: 'none' },
  );
  assert.equal(ordinary.candidates[0]!.legsBare, undefined);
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

  // 整套造型映射到独有的 costume 大类，试衣时整身替换、发型跟随参考图；单件版型字段会被过滤。
  const costume = planVisionCandidates(
    [
      {
        subcategory: 'costume',
        color: '红色',
        garmentAttributes: { fit: 'loose', silhouette: 'a-line', hemLandmark: 'knee', sleeveLength: 'long' },
      },
    ],
    1000,
    2000,
  );
  assert.equal(costume.cropped, false);
  assert.deepEqual(costume.candidates, [{ subcategory: 'costume', category: 'costume', color: '红色', rect: null }]);

  // 具体鞋型保留细分，大类仍是 shoes；旧的 shoes 兜底继续有效。
  for (const [subcategory, color] of [['boots', '黑色'], ['sneakers', '白色'], ['shoes', '棕色']] as const) {
    const shoe = planVisionCandidates([{ subcategory, color }], 1000, 2000);
    assert.deepEqual(shoe.candidates, [{ subcategory, category: 'shoes', color, rect: null }]);
  }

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

test('planVisionCandidates keeps a wig alongside a costume and drops background wigs', () => {
  const person = personSubject([60, 20, 940, 990]);
  // 整套照：costume 覆盖整身（含假发），wig 只框头发；两件都保留，wig 无版型属性。
  const planned = planVisionCandidates(
    [
      { subcategory: 'costume', color: '红色', bbox: [70, 30, 930, 980] },
      { subcategory: 'wig', color: '银色', bbox: [300, 30, 700, 260], garmentAttributes: { fit: 'loose', silhouette: 'a-line' } },
    ],
    1000,
    1000,
    person,
  );
  assert.deepEqual(planned.candidates.map((candidate) => candidate.subcategory), ['costume', 'wig']);
  assert.equal(planned.cropped, true);
  assert.deepEqual(planned.candidates[1], {
    subcategory: 'wig',
    category: 'wigs',
    color: '银色',
    rect: resolveBbox([300, 30, 700, 260], 1000, 1000),
  });
  assert.equal(planned.candidates[1]!.garmentAttributes, undefined);

  // 主体之外（背景其他人/展示）的假发被主体过滤掉。
  const background = planVisionCandidates(
    [
      { subcategory: 'tshirt', color: '白色', bbox: [200, 200, 700, 500] },
      { subcategory: 'wig', color: '粉色', bbox: [60, 500, 140, 620] },
    ],
    1000,
    1000,
    personSubject([200, 200, 800, 900]),
  );
  assert.deepEqual(background.candidates.map((candidate) => candidate.subcategory), ['tshirt']);
  assert.ok(background.warnings.some((warning) => warning.includes('不属于画面主体')));
});

test('planVisionCandidates crops a standalone wig photo to the wig and matches stream planning', () => {
  const planned = planVisionCandidates(
    [{ subcategory: 'wig', color: '银色', bbox: [180, 60, 820, 940] }],
    1000,
    1000,
    garmentSubject([120, 40, 880, 960]),
  );
  assert.equal(planned.candidates.length, 1);
  assert.equal(planned.cropped, true);
  assert.equal(planned.candidates[0]!.subcategory, 'wig');
  assert.equal(planned.candidates[0]!.category, 'wigs');
  assert.deepEqual(planned.candidates[0]!.rect, resolveBbox([180, 60, 820, 940], 1000, 1000));

  // 流式规划与批量结果一致：costume 先到先挂起，wig 到达后一起放出。
  const subject = personSubject([60, 20, 940, 990]);
  const items = [
    { subcategory: 'costume', color: '红色', bbox: [70, 30, 930, 980] },
    { subcategory: 'wig', color: '银色', bbox: [300, 30, 700, 260] },
  ];
  const planner = new VisionCandidateStreamPlanner(1000, 1000);
  planner.setSubject(subject);
  assert.deepEqual(planner.pushItem(items[0]), []);
  const released = planner.pushItem(items[1]);
  assert.deepEqual(planner.closeItems(), []);
  assert.deepEqual(released, planVisionCandidates(items, 1000, 1000, subject).candidates);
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
  // 孤立的高光、光滑、肤色均匀不算证据，要看整条腿这个表面。
  assert.match(prompt, /An isolated highlight on the shin or knee, smoothness, even tone or retouching alone is NOT legwear evidence/);
  assert.match(prompt, /bare legs are often smooth and shiny, have natural shading at the knees and ankles, and vary in tone/);
  assert.match(prompt, /never list legs with only a highlight, smoothness or a single supporting cue as legwear/);
  // 强证据一条即可。
  assert.match(prompt, /STRONG cues — any one is enough: a stocking edge, top band or waistband; thick horizontal folds behind a bent knee or fabric bunching at the ankle/);
  assert.match(prompt, /a reinforced toe seam, darker toe cap or compressed toes; visible mesh or knit texture; or a sheen or opacity that stops at a clear line/);
  // 软证据至少跨部位两条，覆盖整腿均匀、与露肤对比、关节阴影消失和光腿神器质感。
  assert.match(prompt, /SUPPORTING cues — at least two from different areas or types are needed/);
  assert.match(prompt, /colour and finish identical from thigh to ankle with no natural knee redness, knee-back shadow or ankle-bone shading/);
  assert.match(prompt, /the leg is distinctly greyer, paler or more yellow than the hands or face in the same light/);
  assert.match(prompt, /the whole leg lacks pores, veins, moles or hair while exposed skin shows them/);
  assert.match(prompt, /a thick matte, slightly stiff fleece-like surface with rounded knee and ankle contours/);
  assert.match(prompt, /If any strong cue is present, or at least two supporting cues from different areas or types are present, "hosiery" must not be "none"/);
  // 整图磨皮时不能把「没有皮肤细节」单独当证据。
  assert.match(prompt, /When the whole photo is heavily retouched or beauty-filtered, do not count "no skin detail" as a supporting cue/);
  // 光腿神器可以不透、无袜口、无脚趾缝，不能因此判无。
  assert.match(prompt, /fleece-lined skin-tone leggings \("光腿神器"\)/);
  assert.match(prompt, /They may be completely opaque and matte with no visible edge, seam or sheer shine, so never decide from the absence of a stocking edge alone/);
  assert.match(prompt, /stockings \(丝袜 \/ stockings\),.*tights \(连裤袜 \/ tights\)/);
  assert.match(prompt, /"sockLength".*"sockSheerness".*"sockStyle"/);
  assert.match(prompt, /"sockLength":"waist","sockSheerness":"sheer","sockStyle":"plain"/);
  // 鞋类只有鞋跟高度和靴筒高度；帽/包/眼镜/首饰仍无属性。
  assert.match(
    prompt,
    /For items in the 鞋 group only: "heelHeight" \(how high the heel is\), one of "flat", "low", "mid", "high"; "bootShaftHeight" \(where the top of the boot shaft ends on the leg; boots only\), one of "ankle", "mid-calf", "knee", "over-knee"/,
  );
  assert.match(prompt, /Never output heelHeight or bootShaftHeight for items outside the 鞋 group/);
  assert.match(prompt, /Hats, bags, glasses, jewelry and wigs have no shape attributes, and shoes have only heelHeight and bootShaftHeight/);
});

test('vision prompt requires a legwear audit and shows legwear in the output example', () => {
  const prompt = buildVisionPrompt();
  assert.match(prompt, /LEGWEAR AUDIT — required before you answer/);
  // 腿部审计和袜类分列规则只适用于普通穿搭；整套造型不列袜类单品，但如实报告裸腿或穿着袜类。
  assert.match(prompt, /LEGWEAR AUDIT — required before you answer for an ordinary outfit \(skip it for a costume look — see COSTUME LOOKS above\)/);
  assert.match(prompt, /For an ordinary outfit only \(never for a costume look\): Legwear and hosiery/);
  assert.match(prompt, /For an ordinary outfit only: Layered legwear/);
  assert.match(prompt, /This audit applies only when "subject"\."type" is "person" and the look is an ordinary outfit \(not a costume\)\. For a costume look do not list legwear items and do not apply these cues to decide bare legs vs legwear; report "legwearCheck" as described under COSTUME LOOKS instead\./);
  assert.doesNotMatch(prompt, /unless the whole look is listed as one "costume" item/);
  assert.match(prompt, /For a costume look still report "legwearCheck" honestly/);
  assert.doesNotMatch(prompt, /hosiery.{0,40}always\s+"none"|"hosiery"\s*必/);
  assert.match(
    prompt,
    /top-level "legwearCheck" object: \{"legsVisible": true or false, "hosiery": "none" or the subcategory id of the legwear you see, "evidence": the specific observations you relied on, naming the body area when possible\}/,
  );
  assert.match(
    prompt,
    /An isolated highlight on the shin or knee, smoothness, even tone or retouching alone is NOT legwear evidence/,
  );
  assert.match(prompt, /use 肉色 or 裸色 for skin-toned hosiery/);
  assert.match(prompt, /FINAL CHECK before writing the JSON/);
  // 最终检查按加权规则：强证据一条或跨部位软证据两条才必须判有；既不因光滑强制判有，也不因没有袜口强制判无。
  assert.match(
    prompt,
    /if the legs show a strong legwear cue, or at least two supporting cues from different areas or types, "legwearCheck"\."hosiery" must not be "none"; if the sighting is only smooth or shiny skin, or only one supporting cue, it must not produce a legwear item/,
  );
  assert.match(
    prompt,
    /a missing stocking edge is not a reason to set "hosiery" to "none" when the weighted cues are present/,
  );
  // 非肤色主示例只演示格式；正文另给裸腿和肉色丝袜/光腿神器对照示例。
  assert.match(
    prompt,
    /"legwearCheck":\{"legsVisible":true,"hosiery":"tights","evidence":"waistband above the hem and a stocking edge at the ankle"\}/,
  );
  assert.match(
    prompt,
    /"subcategory":"tights","color":"黑色","bbox":\[320,600,680,960\],"garmentAttributes":\{"sockLength":"waist","sockSheerness":"sheer","sockStyle":"plain"\}/,
  );
  assert.doesNotMatch(prompt, /"evidence":"even sheen/);
  assert.match(prompt, /Bare-leg contrast example \(do not list\)/);
  assert.match(prompt, /"hosiery":"none","evidence":"shin highlight only; natural knee and ankle shading; leg matches the hands"/);
  assert.match(prompt, /Skin-toned hosiery \/ 光腿神器 contrast example \(list even without a visible edge\)/);
  assert.match(prompt, /"hosiery":"tights","evidence":"uniform grey matte finish vs hands; no knee shading; fabric creases at ankle"\} plus a "tights" item with color 肉色/);
});

test('vision prompt keeps ordinary-outfit skin-toned hosiery detection separate from the costume bare-leg rule', () => {
  const prompt = buildVisionPrompt();
  // 普通穿搭的肉色丝袜/光腿神器：成本套造型的裸腿规则不得套用到普通穿搭，加权线索成立时即使没有可见袜口也要报告并列为单品。
  assert.match(
    prompt,
    /The costume bare-leg rule \(smooth, even-toned or pale legs are bare skin\) never applies to an ordinary outfit: when the weighted cues are present, report the hosiery in "legwearCheck" and list it as a separate 袜子 item even when the leg has no visible edge\./,
  );
  const ordinaryLine = prompt
    .split('\n')
    .find((line) => line.startsWith('Example for an ordinary outfit with skin-toned hosiery'));
  assert.ok(ordinaryLine, '应有普通穿搭光腿神器的完整 JSON 示例');
  assert.match(ordinaryLine, /光腿神器, list the tights item even without a visible edge/);
  const body = JSON.parse(ordinaryLine.slice(ordinaryLine.indexOf('{')).replace(/\.$/, ''));
  assert.equal(body.subject.type, 'person');
  assert.equal(body.legwearCheck.legsVisible, true);
  assert.equal(body.legwearCheck.hosiery, 'tights');
  const tights = body.items.find((item: { subcategory: string }) => item.subcategory === 'tights');
  assert.ok(tights, '示例的 items 里应列出 tights 单品');
  assert.equal(tights.color, '肉色');
  assert.deepEqual(tights.garmentAttributes, { sockLength: 'waist', sockSheerness: 'opaque', sockStyle: 'plain' });
  // 加权线索与「缺袜口不能判无」的旧规则仍在（历史回归修复不被覆盖）。
  assert.match(prompt, /if the legs show a strong legwear cue, or at least two supporting cues from different areas or types, "legwearCheck"\."hosiery" must not be "none"/);
  assert.match(prompt, /a missing stocking edge is not a reason to set "hosiery" to "none" when the weighted cues are present/);
  // 整套造型的袜类示例不再教「必须看到袜口」。
  const cosplayLine = prompt
    .split('\n')
    .find((line) => line.startsWith('Example for a cosplay look that visibly includes stockings'));
  assert.ok(cosplayLine);
  assert.match(cosplayLine, /"evidence":"white opaque tights evenly covering the legs with a waistband above the hem and no natural knee shading"/);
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
  assert.match(prompt, /sockStyle, scarfLength, scarfWidth, tieWidth, tieLength, heelHeight and bootShaftHeight when that part of the garment is clearly visible enough to judge/);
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
    /Outerwear and bottoms are large items — .*outerwear \(外套\),.*jeans \(牛仔裤\),.*slacks \(西裤\),.*shorts \(短裤\),.*skirt \(半身裙\)/,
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

test('planVisionCandidates keeps only heel and boot shaft attributes on shoes', () => {
  const plan = planVisionCandidates(
    [
      {
        subcategory: 'boots',
        color: '黑色',
        bbox: [300, 500, 500, 900],
        garmentAttributes: { heelHeight: 'high', bootShaftHeight: 'knee', fit: 'loose', sockLength: 'ankle' },
      },
      {
        subcategory: 'sneakers',
        color: '白色',
        bbox: [500, 500, 700, 900],
        garmentAttributes: { heelHeight: 'flat', bootShaftHeight: 'nope' },
      },
      {
        subcategory: 'tshirt',
        color: '白色',
        bbox: [100, 100, 400, 400],
        garmentAttributes: { heelHeight: 'high', fit: 'loose' },
      },
    ],
    1000,
    1000,
  );
  assert.equal(plan.candidates.length, 3);
  assert.deepEqual(plan.candidates[0]!.garmentAttributes, { heelHeight: 'high', bootShaftHeight: 'knee' });
  assert.deepEqual(plan.candidates[1]!.garmentAttributes, { heelHeight: 'flat' });
  // 鞋类字段不会留在其他品类上。
  assert.deepEqual(plan.candidates[2]!.garmentAttributes, { fit: 'loose' });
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

test('assertVisionReady accepts a dedicated vision API key without a relay key', () => {
  const base = makeConfig();
  assert.doesNotThrow(() =>
    assertVisionReady({ ...base, relay: { ...base.relay, apiKey: '', visionApiKey: 'vision-only-key' } }),
  );
  assert.doesNotThrow(() =>
    assertVisionReady({ ...base, relay: { ...base.relay, baseUrl: '', visionBaseUrl: 'https://vision.example' } }),
  );
  assert.throws(
    () => assertVisionReady({ ...base, relay: { ...base.relay, baseUrl: '', visionBaseUrl: '' } }),
    /未配置视觉模型地址或中转地址/,
  );
  assert.throws(
    () => assertVisionReady({ ...base, relay: { ...base.relay, apiKey: '', visionApiKey: '' } }),
    /视觉模型 API Key 或中转 API Key|RELAY_API_KEY/,
  );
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
      props: [],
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

test('shared vision recognition can skip pose references while keeping multi-item crops and pattern', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-reuse-'));
  try {
    const ledger: WardrobeRunRecord[] = [];
    const outcome = await runVisionRecognition({
      image: await flatJpeg(1000, 1500),
      width: 1000,
      height: 1500,
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      withPoseReference: false,
      summaryLabel: '买前候选识别',
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 8,
        content: JSON.stringify({
          subject: { type: 'person', description: 'woman in a shirt and jeans', bbox: [100, 100, 900, 1400] },
          action: { label: '侧身叉腰', prompt: 'standing with right hand on hip' },
          items: [
            { subcategory: 'tshirt', color: '白色', pattern: '纯色', bbox: [150, 150, 850, 600] },
            { subcategory: 'jeans', color: '蓝色', bbox: [150, 600, 850, 1200] },
          ],
        }),
      }),
    });

    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.itemCount, 2);
    assert.equal(outcome.record.estimatedSummary, '买前候选识别 2 件 · gemini-2.5-flash');
    assert.equal(outcome.candidates.length, 2);
    assert.equal(outcome.candidates[0]!.pattern, '纯色');
    assert.equal(outcome.candidates[0]!.cropped, true);
    assert.equal(outcome.candidates[1]!.subcategory, 'jeans');
    assert.equal(outcome.action, null);
    assert.equal(outcome.poseReference, undefined);
    assert.equal(ledger.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision parse exposes a cropped pose reference photo for person actions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-pose-ref-'));
  try {
    const withSubject = await runWardrobeVisionParse({
      image: await flatJpeg(1200, 1600),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: JSON.stringify({
          subject: { type: 'person', description: 'woman in a dress', bbox: [200, 100, 800, 1000] },
          action: { label: '侧身叉腰', prompt: 'Angle the body 45 degrees, right hand on hip, soft smile.' },
          items: [{ subcategory: 'dress', color: '红色', bbox: [250, 150, 750, 900] }],
        }),
      }),
    });
    assert.equal(withSubject.record.status, 'succeeded');
    assert.deepEqual(withSubject.action, {
      label: '侧身叉腰',
      prompt: 'Angle the body 45 degrees, right hand on hip, soft smile.',
      props: [],
    });
    assert.ok(withSubject.poseReference && withSubject.poseReference.length > 0);
    const cropped = await sharp(withSubject.poseReference).metadata();
    assert.equal(cropped.format, 'jpeg');
    assert.ok((cropped.height ?? 0) <= 1024);
    // 按主体 bbox（含 6% 留边）裁剪，明显窄于整张 1200 宽的图。
    assert.ok((cropped.width ?? 0) < 900, `expected cropped width < 900, got ${cropped.width}`);

    // 没有 subject 时退回整张图，长边压到 1024。
    const whole = await runWardrobeVisionParse({
      image: await flatJpeg(1200, 1600),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: JSON.stringify({
          action: { label: '叉腰', prompt: 'hand on hip' },
          items: [{ subcategory: 'dress', color: '红色', bbox: [250, 150, 750, 900] }],
        }),
      }),
    });
    assert.ok(whole.poseReference);
    const wholeMeta = await sharp(whole.poseReference).metadata();
    assert.equal(wholeMeta.height, 1024);

    // 非人物主体和解析失败都没有参考图。
    const garment = await runWardrobeVisionParse({
      image: await flatJpeg(1200, 1600),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: JSON.stringify({
          subject: { type: 'garment', description: 'dress on hanger', bbox: [200, 100, 800, 1000] },
          action: { label: '侧身叉腰', prompt: 'hand on hip' },
          items: [{ subcategory: 'dress', color: '红色', bbox: [250, 150, 750, 900] }],
        }),
      }),
    });
    assert.equal(garment.action, null);
    assert.equal(garment.poseReference, undefined);

    const failed = await runWardrobeVisionParse({
      image: await flatJpeg(1200, 1600),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: 'not json',
      }),
    });
    assert.equal(failed.record.status, 'failed');
    assert.equal(failed.poseReference, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolvePoseReferenceRect includes prop bboxes and falls back to the whole photo', () => {
  const subject = { type: 'person' as const, bbox: [300, 100, 700, 1000] as [number, number, number, number] };
  const noProps = resolvePoseReferenceRect(subject, [], 1200, 1600);
  assert.ok(noProps);

  // 道具在主体框内：范围不变。
  const inside = resolvePoseReferenceRect(
    subject,
    [{ label: '书', description: 'a book', bbox: [400, 300, 500, 400] }],
    1200,
    1600,
  );
  assert.deepEqual(inside, noProps);

  // 道具在主体框外：扩到并集。
  const outside = resolvePoseReferenceRect(
    subject,
    [{ label: '单车', description: 'a bicycle', bbox: [100, 200, 400, 900] }],
    1200,
    1600,
  );
  assert.ok(outside);
  assert.ok(outside.left < noProps.left);
  assert.ok(outside.width > noProps.width);

  // 多个道具取并集。
  const multiple = resolvePoseReferenceRect(
    subject,
    [
      { label: '单车', description: 'a bicycle', bbox: [100, 200, 400, 900] },
      { label: '伞', description: 'an umbrella', bbox: [600, 0, 900, 300] },
    ],
    1200,
    1600,
  );
  assert.ok(multiple);
  assert.ok(multiple.left < noProps.left);
  assert.ok(multiple.width > outside.width);

  // 任一道具缺 bbox 用整张图；没有主体 bbox 也一样。
  assert.equal(
    resolvePoseReferenceRect(subject, [{ label: '椅子', description: '' }], 1200, 1600),
    undefined,
  );
  assert.equal(
    resolvePoseReferenceRect(undefined, [{ label: '椅子', description: '', bbox: [0, 0, 100, 100] }], 1200, 1600),
    undefined,
  );
});

test('vision parse widens the pose reference to include action props', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-prop-ref-'));
  try {
    const outcome = await runWardrobeVisionParse({
      image: await flatJpeg(1200, 1600),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: JSON.stringify({
          subject: { type: 'person', description: 'woman sitting on a chair', bbox: [400, 100, 700, 1000] },
          action: {
            label: '坐椅比耶',
            prompt: 'Sit on a wooden chair and raise her left hand in a V sign.',
            props: [{ label: '木椅', description: 'a wooden chair', bbox: [100, 500, 900, 980] }],
          },
          items: [],
        }),
      }),
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.action?.label, '坐椅比耶');
    assert.deepEqual(outcome.action?.props, [
      { label: '木椅', description: 'a wooden chair', bbox: [100, 500, 900, 980] },
    ]);
    assert.ok(outcome.poseReference);
    const meta = await sharp(outcome.poseReference).metadata();
    // 只裁主体框会窄得多；并上椅子后参考图明显更宽。
    assert.ok((meta.width ?? 0) > 600, `expected prop-aware width > 600, got ${meta.width}`);
    assert.ok((meta.height ?? 0) <= 1024);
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
  // 内层丝袜按同一套强/软证据判断，不再要求必须看到分层边界。
  assert.match(prompt, /must still be listed whenever that leg area shows a strong cue or at least two supporting cues from the legwear audit, even when no edge or boundary is visible/);
  assert.match(prompt, /Do not add inner hosiery from smoothness or shine alone/);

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

type SubjectBbox = [number, number, number, number];

function personSubject(bbox: SubjectBbox = [100, 100, 900, 900]) {
  return { type: 'person' as const, bbox };
}

function garmentSubject(bbox: SubjectBbox = [100, 100, 900, 900]) {
  return { type: 'garment' as const, bbox };
}

test('vision prompt confirms the photo subject first and scopes items to it', () => {
  const prompt = buildVisionPrompt();
  assert.match(prompt, /STEP 1 — CONFIRM THE SUBJECT before you list anything/);
  assert.match(prompt, /"type": "person" \| "garment" \| "none"/);
  assert.match(prompt, /largest, most central, fully visible person in the foreground/);
  assert.match(prompt, /rack, shelf, bed, chair or sofa/);
  assert.match(prompt, /mirror, reflection, photograph, screen or poster/);
  assert.match(prompt, /background mannequins/);
  assert.match(prompt, /held up separately/);
  assert.match(prompt, /"bbox" must enclose that garment or all pieces of the outfit/);
  assert.match(prompt, /This audit applies only when "subject"\."type" is "person"/);
  assert.match(prompt, /When "subject"\."type" is "person", also describe the main person's body pose\/action, facial expression and any props they use/);
  assert.match(
    prompt,
    /If the subject is not a person \(type "garment" or "none"\), set "label" and "prompt" to empty strings and "props" to an empty array/,
  );
  assert.match(prompt, /\(4\) "subject" is present and every item in "items" belongs to the subject/);
  assert.match(prompt, /\(5\) "legwearCheck" and "action" describe only the subject person/);
  assert.match(prompt, /every prop in "action"\."props" is named in "action"\."prompt"/);
  assert.match(prompt, /Example for a single garment photo/);
  assert.match(prompt, /"subject":\{"type":"person","description":"[^"]+","bbox":\[80,40,920,980\]\}/);
  assert.match(
    prompt,
    /"subject":\{"type":"garment","description":"white shirt on a hanger","bbox":\[240,120,760,880\]\}/,
  );
});

test('parseVisionOutput extracts the confirmed subject and tolerates missing or malformed values', () => {
  const parsed = parseVisionOutput(
    JSON.stringify({
      subject: { type: ' Person ', description: '  woman   in a beige cardigan ', bbox: [900, 900, 100, 100] },
      items: [],
    }),
  );
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.ok && parsed.subject, {
    type: 'person',
    description: 'woman in a beige cardigan',
    bbox: [100, 100, 900, 900],
  });

  const minimal = parseVisionOutput(
    JSON.stringify({ subject: { type: 'garment', bbox: [200, 100, 800, 900] }, items: [] }),
  );
  assert.deepEqual(minimal.ok && minimal.subject, { type: 'garment', bbox: [200, 100, 800, 900] });

  assert.deepEqual(parseVisionSubject({ type: 'none', description: 'x', bbox: [1, 2, 3, 4] }), { type: 'none' });
  assert.equal(parseVisionSubject({ type: 'person', bbox: 'bad' })?.bbox, undefined);
  assert.equal(parseVisionSubject({ type: 'person', bbox: [5, 5, 5, 5] })?.bbox, undefined);
  assert.equal(parseVisionSubject({ type: 'animal', bbox: [1, 2, 3, 4] }), undefined);
  assert.equal(parseVisionSubject('person'), undefined);
  assert.equal(parseVisionSubject(null), undefined);
  assert.equal(parseVisionSubject({ type: 'person', description: 'x'.repeat(200) })?.description?.length, 120);

  const missing = parseVisionOutput('{"items":[]}');
  assert.equal(missing.ok && 'subject' in missing, false);
  const malformed = parseVisionOutput('{"subject":"person","items":[]}');
  assert.equal(malformed.ok && 'subject' in malformed, false);
  assert.equal(malformed.ok && malformed.subject, undefined);
});

test('planVisionCandidates keeps only items inside the confirmed subject and warns about ignored ones', () => {
  const planned = planVisionCandidates(
    [
      { subcategory: 'tshirt', color: '白色', bbox: [200, 200, 700, 500] },
      { subcategory: 'handbag', color: '棕色', bbox: [850, 500, 1000, 600] },
      { subcategory: 'knit', color: '米色', bbox: [900, 500, 1000, 600] },
    ],
    1000,
    1000,
    personSubject(),
  );
  assert.deepEqual(
    planned.candidates.map((candidate) => candidate.subcategory),
    ['tshirt', 'handbag'],
  );
  assert.equal(planned.cropped, true);
  assert.ok(
    planned.warnings.includes(
      '已忽略 1 件不属于画面主体的单品（可能来自背景、其他人物或周围物品），只保留主体上的单品；如有遗漏请手动添加',
    ),
  );
});

test('planVisionCandidates keeps items without a usable box and never counts them as outside the subject', () => {
  const planned = planVisionCandidates(
    [
      { subcategory: 'tshirt', color: '白色', bbox: [200, 200, 700, 500] },
      { subcategory: 'knit', color: '米色' },
      { subcategory: 'shirt', color: '蓝色', bbox: [1, 2, 3] },
    ],
    1000,
    1000,
    personSubject(),
  );
  assert.deepEqual(
    planned.candidates.map((candidate) => candidate.subcategory),
    ['tshirt'],
  );
  assert.equal(
    planned.warnings.some((warning) => warning.includes('不属于画面主体')),
    false,
  );
});

test('planVisionCandidates tests zero-area item boxes by their center point', () => {
  const inside = planVisionCandidates(
    [
      { subcategory: 'tshirt', color: '白色', bbox: [200, 200, 700, 500] },
      { subcategory: 'earrings', color: '金色', bbox: [500, 300, 500, 300] },
    ],
    1000,
    1000,
    personSubject(),
  );
  assert.deepEqual(
    inside.candidates.map((candidate) => candidate.subcategory),
    ['tshirt', 'earrings'],
  );

  const outside = planVisionCandidates(
    [
      { subcategory: 'tshirt', color: '白色', bbox: [200, 200, 700, 500] },
      { subcategory: 'earrings', color: '金色', bbox: [970, 300, 970, 300] },
    ],
    1000,
    1000,
    personSubject(),
  );
  assert.deepEqual(
    outside.candidates.map((candidate) => candidate.subcategory),
    ['tshirt'],
  );
  assert.ok(outside.warnings.some((warning) => warning.includes('已忽略 1 件不属于画面主体的单品')));
});

test('planVisionCandidates reports when every item falls outside the confirmed subject', () => {
  const planned = planVisionCandidates(
    [
      { subcategory: 'knit', color: '米色', bbox: [900, 500, 1000, 600] },
      { subcategory: 'jeans', color: '蓝色', bbox: [900, 600, 1000, 900] },
    ],
    1000,
    1000,
    personSubject(),
  );
  assert.deepEqual(planned.candidates, []);
  assert.equal(planned.cropped, false);
  assert.ok(
    planned.warnings.includes('识别到的 2 件单品都不属于画面主体，已全部忽略；请确认照片主体完整或手动添加单品'),
  );
  assert.equal(
    planned.warnings.some((warning) => warning.includes('没有识别到有效的单品位置')),
    false,
  );
});

test('planVisionCandidates ignores a missing, none or boxless subject like legacy output', () => {
  const items = [
    { subcategory: 'tshirt', color: '白色', bbox: [200, 200, 700, 500] },
    { subcategory: 'knit', color: '米色', bbox: [900, 500, 1000, 600] },
  ];
  const legacy = planVisionCandidates(items, 1000, 1000);
  assert.deepEqual(planVisionCandidates(items, 1000, 1000, { type: 'none' }), legacy);
  assert.deepEqual(planVisionCandidates(items, 1000, 1000, { type: 'person' }), legacy);
  assert.equal(legacy.candidates.length, 2);
});

test('planVisionCandidates filters by subject before applying the item limit', () => {
  const outsideItem = (i: number) => ({
    subcategory: 'knit',
    color: '米色',
    bbox: [900, 40 + i * 70, 1000, 90 + i * 70],
  });
  const insideItem = (i: number) => ({
    subcategory: 'tshirt',
    color: '白色',
    bbox: [100 + (i % 4) * 200, 100 + Math.floor(i / 4) * 200, 160 + (i % 4) * 200, 160 + Math.floor(i / 4) * 200],
  });

  const sixOutsideFirst = planVisionCandidates(
    [...Array.from({ length: 6 }, (_, i) => outsideItem(i)), ...Array.from({ length: 6 }, (_, i) => insideItem(i))],
    1000,
    1000,
    personSubject(),
  );
  assert.deepEqual(
    sixOutsideFirst.candidates.map((candidate) => candidate.subcategory),
    Array(6).fill('tshirt'),
  );
  assert.equal(
    sixOutsideFirst.warnings.some((warning) => warning.includes('只保留前')),
    false,
  );

  const twelveInside = planVisionCandidates(
    [...Array.from({ length: 3 }, (_, i) => outsideItem(i)), ...Array.from({ length: 12 }, (_, i) => insideItem(i))],
    1000,
    1000,
    personSubject(),
  );
  assert.equal(twelveInside.candidates.length, 10);
  assert.ok(
    twelveInside.warnings.includes(
      '已忽略 3 件不属于画面主体的单品（可能来自背景、其他人物或周围物品），只保留主体上的单品；如有遗漏请手动添加',
    ),
  );
  assert.ok(twelveInside.warnings.includes('识别到 12 件单品，只保留前 10 件'));
});

test('planVisionCandidates ignores background items before applying the occlusion skip', () => {
  const planned = planVisionCandidates(
    [
      { subcategory: 'tshirt', color: '白色', bbox: [200, 200, 700, 500] },
      {
        subcategory: 'outerwear',
        color: '黑色',
        bbox: [900, 100, 1000, 400],
        garmentAttributes: { occluded: true, visibleParts: ['collar'], occlusionConfidence: 'weak' },
      },
    ],
    1000,
    1000,
    personSubject(),
  );
  assert.deepEqual(
    planned.candidates.map((candidate) => candidate.subcategory),
    ['tshirt'],
  );
  assert.ok(planned.warnings.some((warning) => warning.includes('已忽略 1 件不属于画面主体的单品')));
  assert.equal(
    planned.warnings.some((warning) => warning.includes('已跳过一件被遮挡')),
    false,
  );
});

test('planVisionCandidates crops a single garment photo to the confirmed garment subject', () => {
  const planned = planVisionCandidates(
    [{ subcategory: 'dress', color: '红色', bbox: [200, 200, 600, 800] }],
    1000,
    1000,
    garmentSubject([180, 180, 620, 820]),
  );
  assert.equal(planned.candidates.length, 1);
  assert.equal(planned.cropped, true);
  assert.deepEqual(planned.candidates[0]!.rect, resolveBbox([200, 200, 600, 800], 1000, 1000));
});

test('planVisionCandidates falls back to the whole photo when a single garment has no usable box', () => {
  const planned = planVisionCandidates([{ subcategory: 'dress', color: '红色' }], 1000, 1000, garmentSubject());
  assert.equal(planned.candidates.length, 1);
  assert.equal(planned.cropped, false);
  assert.equal(planned.candidates[0]!.rect, null);
  assert.ok(planned.warnings.includes('识别到单件衣物但没有有效的位置信息，已使用整张照片作为正面图'));
});

test('planVisionCandidates keeps the whole photo when the single garment fills the frame', () => {
  const planned = planVisionCandidates(
    [{ subcategory: 'dress', color: '红色', bbox: [5, 5, 995, 995] }],
    1000,
    1000,
    garmentSubject([0, 0, 1000, 1000]),
  );
  assert.equal(planned.candidates.length, 1);
  assert.equal(planned.cropped, false);
  assert.equal(planned.candidates[0]!.rect, null);
  assert.deepEqual(planned.warnings, []);
});

test('planVisionCandidates keeps the whole photo for a single item on a person subject', () => {
  const planned = planVisionCandidates(
    [{ subcategory: 'dress', color: '红色', bbox: [200, 200, 600, 800] }],
    1000,
    1000,
    personSubject(),
  );
  assert.equal(planned.candidates.length, 1);
  assert.equal(planned.cropped, false);
  assert.equal(planned.candidates[0]!.rect, null);
});

test('planVisionCandidates crops the remaining single garment when another item has no valid box', () => {
  const planned = planVisionCandidates(
    [
      { subcategory: 'dress', color: '红色', bbox: [200, 200, 600, 800] },
      { subcategory: 'knit', color: '米色', bbox: [1, 2, 3] },
    ],
    1000,
    1000,
    garmentSubject(),
  );
  assert.deepEqual(
    planned.candidates.map((candidate) => candidate.subcategory),
    ['dress'],
  );
  assert.equal(planned.cropped, true);
  assert.deepEqual(planned.candidates[0]!.rect, resolveBbox([200, 200, 600, 800], 1000, 1000));
  assert.ok(planned.warnings.includes('1 件单品的裁剪区域无效，已跳过'));
});

test('legwearAuditWarnings only audits a person subject', () => {
  const candidates = [{ category: 'bottoms' as const }];
  assert.deepEqual(legwearAuditWarnings({ legsVisible: true, hosiery: 'tights' }, candidates, { type: 'garment' }), []);
  assert.deepEqual(legwearAuditWarnings({ legsVisible: true, hosiery: 'tights' }, candidates, { type: 'none' }), []);
  assert.deepEqual(legwearAuditWarnings({ legsVisible: true, hosiery: 'tights' }, candidates, personSubject()), [
    '识别提示：模型判断腿部穿着连裤袜，但没有列为单品，请核对是否漏了袜类',
  ]);
});

test('vision parse keeps only the main person items and warns about ignored background items', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-subject-person-'));
  try {
    const outcome = await runWardrobeVisionParse({
      image: await flatJpeg(600, 800),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: JSON.stringify({
          subject: { type: 'person', description: 'woman in a white tee', bbox: [100, 100, 900, 900] },
          action: { label: '正面站立', prompt: 'standing facing the camera with arms relaxed' },
          items: [
            { subcategory: 'tshirt', color: '白色', bbox: [200, 200, 800, 800] },
            { subcategory: 'knit', color: '米色', bbox: [900, 500, 1000, 600] },
          ],
        }),
      }),
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.itemCount, 1);
    assert.deepEqual(
      outcome.candidates.map((candidate) => candidate.subcategory),
      ['tshirt'],
    );
    assert.equal(outcome.candidates[0]!.cropped, false);
    assert.match(outcome.warnings.join('\n'), /已忽略 1 件不属于画面主体的单品/);
    assert.deepEqual(outcome.action, { label: '正面站立', prompt: 'standing facing the camera with arms relaxed', props: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision parse crops a single garment to its subject and drops a non-person action', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-subject-garment-'));
  try {
    const outcome = await runWardrobeVisionParse({
      image: await flatJpeg(1000, 1000),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: JSON.stringify({
          subject: { type: 'garment', description: 'white shirt on a hanger', bbox: [240, 120, 760, 880] },
          action: { label: '正面站立', prompt: 'standing facing the camera' },
          legwearCheck: { legsVisible: true, hosiery: 'tights', evidence: 'sheen' },
          items: [{ subcategory: 'shirt', color: '白色', bbox: [250, 130, 750, 870] }],
        }),
      }),
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.action, null);
    assert.equal(outcome.candidates.length, 1);
    assert.equal(outcome.candidates[0]!.cropped, true);
    const meta = await sharp(outcome.candidates[0]!.image).metadata();
    assert.ok((meta.width ?? 0) < 1000 && (meta.height ?? 0) < 1000);
    assert.doesNotMatch(outcome.warnings.join('\n'), /模型判断腿部穿着/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision parse audits legwear against the filtered subject candidates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-subject-legwear-'));
  try {
    const outcome = await runWardrobeVisionParse({
      image: await flatJpeg(600, 800),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: JSON.stringify({
          subject: { type: 'person', bbox: [100, 100, 900, 900] },
          legwearCheck: { legsVisible: true, hosiery: 'tights', evidence: 'sheen' },
          items: [
            { subcategory: 'dress', color: '黑色', bbox: [200, 200, 800, 800] },
            { subcategory: 'tights', color: '肉色', bbox: [900, 500, 1000, 600] },
          ],
        }),
      }),
    });
    assert.deepEqual(
      outcome.candidates.map((candidate) => candidate.subcategory),
      ['dress'],
    );
    const joined = outcome.warnings.join('\n');
    assert.match(joined, /已忽略 1 件不属于画面主体的单品/);
    assert.match(joined, /模型判断腿部穿着连裤袜，但没有列为单品/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision parse succeeds with no candidates when every item falls outside the subject', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-subject-empty-'));
  try {
    const outcome = await runWardrobeVisionParse({
      image: await flatJpeg(600, 800),
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ChatCompletionResult> => ({
        status: 'succeeded',
        totalLatencyMs: 5,
        content: JSON.stringify({
          subject: { type: 'person', bbox: [100, 100, 900, 900] },
          items: [
            { subcategory: 'knit', color: '米色', bbox: [900, 500, 1000, 600] },
            { subcategory: 'knit', color: '灰色', bbox: [900, 600, 1000, 700] },
          ],
        }),
      }),
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.itemCount, 0);
    assert.deepEqual(outcome.candidates, []);
    assert.match(outcome.warnings.join('\n'), /识别到的 2 件单品都不属于画面主体，已全部忽略/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stream planner holds the first item until a second usable item appears, then matches batch cropping', () => {
  const subject = personSubject([0, 0, 1000, 1000]);
  const items = [
    { subcategory: 'tshirt', color: '白色', bbox: [100, 200, 300, 400] },
    { subcategory: 'jeans', color: '蓝色', bbox: [200, 500, 800, 900] },
    { subcategory: 'hat', color: '黑色', bbox: [300, 50, 500, 150] },
  ];
  const planner = new VisionCandidateStreamPlanner(1000, 1000);
  planner.setSubject(subject);

  assert.deepEqual(planner.pushItem(items[0]), []);
  const released = planner.pushItem(items[1]);
  assert.equal(released.length, 2);
  const third = planner.pushItem(items[2]);
  assert.equal(third.length, 1);
  assert.deepEqual(planner.closeItems(), []);

  const batch = planVisionCandidates(items, 1000, 1000, subject);
  assert.deepEqual([...released, ...third], batch.candidates);
});

test('stream planner applies the single-item rule only once the items array closes', () => {
  const item = { subcategory: 'dress', color: '黑色', bbox: [200, 200, 800, 900] };

  const personPlanner = new VisionCandidateStreamPlanner(1000, 2000);
  personPlanner.setSubject(personSubject([100, 100, 900, 1900]));
  assert.deepEqual(personPlanner.pushItem(item), []);
  assert.deepEqual(personPlanner.closeItems(), planVisionCandidates([item], 1000, 2000, personSubject([100, 100, 900, 1900])).candidates);
  assert.deepEqual(personPlanner.closeItems(), []);

  const garmentPlanner = new VisionCandidateStreamPlanner(1000, 2000);
  const garment = garmentSubject([100, 100, 900, 1000]);
  garmentPlanner.setSubject(garment);
  assert.deepEqual(garmentPlanner.pushItem(item), []);
  assert.deepEqual(garmentPlanner.closeItems(), planVisionCandidates([item], 1000, 2000, garment).candidates);
});

test('stream planner does not switch to multi-item cropping when the second item has no usable box', () => {
  const subject = personSubject([0, 0, 1000, 1000]);
  const items = [
    { subcategory: 'tshirt', color: '白色', bbox: [100, 200, 300, 400] },
    { subcategory: 'jeans', color: '蓝色', bbox: 'bad' },
  ];
  const planner = new VisionCandidateStreamPlanner(1000, 1000);
  planner.setSubject(subject);
  assert.deepEqual(planner.pushItem(items[0]), []);
  assert.deepEqual(planner.pushItem(items[1]), []);
  assert.deepEqual(planner.closeItems(), planVisionCandidates(items, 1000, 1000, subject).candidates);
});

test('stream planner buffers until subject arrives, filters outside items, skips weak occlusion and caps at 10', () => {
  const subject = personSubject([100, 100, 900, 900]);
  const outside = { subcategory: 'hat', color: '黑色', bbox: [920, 920, 1000, 1000] };
  const weak = {
    subcategory: 'outerwear',
    color: '藏青',
    bbox: [200, 200, 800, 800],
    garmentAttributes: { occluded: true, occlusionConfidence: 'weak', visibleParts: ['cuff'] },
  };
  const shirt = { subcategory: 'tshirt', color: '白色', bbox: [200, 200, 500, 500] };
  const pants = { subcategory: 'jeans', color: '蓝色', bbox: [200, 500, 700, 800] };

  const planner = new VisionCandidateStreamPlanner(1000, 1000);
  assert.deepEqual(planner.pushItem(outside), []);
  assert.deepEqual(planner.pushItem(weak), []);
  assert.deepEqual(planner.pushItem(shirt), []);
  assert.deepEqual(planner.pushItem(pants), []);
  // 主体未到前不能判断归属，也不应该发出任何候选。
  const pending = planner.pushItem({ subcategory: 'hat', color: '灰色', bbox: [250, 100, 450, 200] });
  assert.deepEqual(pending, []);
  const released = planner.setSubject(subject);
  assert.deepEqual(released, planVisionCandidates([shirt, pants, { subcategory: 'hat', color: '灰色', bbox: [250, 100, 450, 200] }], 1000, 1000, subject).candidates);

  const manyPlanner = new VisionCandidateStreamPlanner(1000, 1000);
  manyPlanner.setSubject(personSubject([0, 0, 1000, 1000]));
  const many = Array.from({ length: 12 }, (_, index) => ({
    subcategory: 'tshirt',
    color: '白色',
    bbox: [index * 10, index * 10, index * 10 + 100, index * 10 + 100],
  }));
  const emitted = many.flatMap((item) => manyPlanner.pushItem(item)).concat(manyPlanner.closeItems());
  assert.equal(emitted.length, 10);
  assert.deepEqual(emitted, planVisionCandidates(many, 1000, 1000, personSubject([0, 0, 1000, 1000])).candidates);
});

test('stream planner applies legwearCheck to costume candidates once items close', () => {
  const subject = personSubject([100, 100, 900, 1900]);
  const items = [
    { subcategory: 'costume', color: '白色', bbox: [100, 100, 900, 1900] },
    { subcategory: 'wig', color: '银色', bbox: [300, 100, 700, 400] },
  ];
  const planner = new VisionCandidateStreamPlanner(1000, 2000);
  planner.setSubject(subject);
  // 提示词里 legwearCheck 在 items 之前到达。
  planner.setLegwearCheck({ legsVisible: true, hosiery: 'none' });
  assert.deepEqual(planner.pushItem(items[0]), []);
  const released = planner.pushItem(items[1]).concat(planner.closeItems());
  assert.deepEqual(released.map((candidate) => candidate.legsBare), [true, undefined]);
  assert.deepEqual(
    released,
    planVisionCandidates(items, 1000, 2000, subject, { legsVisible: true, hosiery: 'none' }).candidates,
  );

  const hosieryPlanner = new VisionCandidateStreamPlanner(1000, 2000);
  hosieryPlanner.setSubject(subject);
  hosieryPlanner.setLegwearCheck({ legsVisible: true, hosiery: 'tights' });
  hosieryPlanner.pushItem(items[0]);
  const hosieryReleased = hosieryPlanner.pushItem(items[1]).concat(hosieryPlanner.closeItems());
  assert.deepEqual(hosieryReleased.map((candidate) => candidate.legsBare), [false, undefined]);
});

test('vision prompt records high-low hems, slits, skirt styles and shoe construction', () => {
  const prompt = buildVisionPrompt();
  assert.match(prompt, /hemShape/);
  assert.match(prompt, /backHemLandmark/);
  assert.match(prompt, /front hem is visibly shorter than the back/i);
  assert.match(prompt, /slit: "both-sides"|"both-sides"/);
  assert.match(prompt, /ruffle tiers.*not slits/i);
  assert.match(prompt, /qipao-dress/);
  assert.match(prompt, /pumps/);
  assert.match(prompt, /Do not choose "heels" just because/i);
  assert.match(prompt, /closed-toe, low-cut, slip-on shoe.*pumps/i);
});

test('vision prompt records high-low hems, slits, skirt styles and shoe construction', () => {
  const prompt = buildVisionPrompt();
  assert.match(prompt, /hemShape/);
  assert.match(prompt, /backHemLandmark/);
  assert.match(prompt, /front hem is visibly shorter than the back/i);
  assert.match(prompt, /slit: "both-sides"|"both-sides"/);
  assert.match(prompt, /ruffle tiers.*not slits/i);
  assert.match(prompt, /qipao-dress/);
  assert.match(prompt, /pumps/);
  assert.match(prompt, /Do not choose "heels" just because/i);
  assert.match(prompt, /closed-toe, low-cut, slip-on shoe.*pumps/i);
});

test('vision prompt guides selection of specific garments, socks, jewelry and hair accessories', () => {
  const prompt = buildVisionPrompt();
  for (const id of [
    'tank-top',
    'polo',
    'cardigan',
    'vest',
    'blazer',
    'trench-coat',
    'coat',
    'down-jacket',
    'leather-jacket',
    'wide-leg-pants',
    'straight-pants',
    'cargo-pants',
    'sweatpants',
    'leggings',
    'shorts',
    'beret',
    'fedora',
    'bucket-bag',
    'clutch',
    'messenger-bag',
    'belt-bag',
    'silk-scarf',
    'bandana',
    'bow-tie',
    'ascot',
    'goggles',
    'no-show-socks',
    'over-knee-socks',
    'slouch-socks',
    'fishnet-stockings',
    'bracelet',
    'ring',
    'brooch',
    'hairband',
    'hair-clip',
    'hair-tie',
  ]) {
    assert.match(prompt, new RegExp(`\\b${id}\\b`), id);
  }
  assert.match(prompt, /tops and outerwear.*construction/i);
  assert.match(prompt, /blazer.*lapel/i);
  assert.match(prompt, /cardigan.*open front/i);
  assert.match(prompt, /shorts.*hemLandmark/i);
  assert.match(prompt, /no-show\s+socks?.*only.*visible|only.*visible.*no-show\s+socks?/i);
  assert.match(prompt, /select jewelry.*by where it is worn/i);
  assert.match(prompt, /brooch.*not.*necklace/i);
  assert.match(prompt, /hairband.*head|headband.*across the head/i);
  assert.match(prompt, /costume.*hair accessor|hair accessor.*costume/i);
});

test('vision candidate planning keeps high-low hem and slit attributes on a skirt item', () => {
  const plan = planVisionCandidates(
    [
      {
        subcategory: 'high-low-dress',
        color: '浅蓝',
        bbox: [200, 200, 800, 900],
        garmentAttributes: {
          hemShape: 'high-low',
          hemLandmark: 'upper-thigh',
          backHemLandmark: 'ankle',
          slit: 'both-sides',
          slitLandmark: 'upper-thigh',
        },
      },
    ],
    1000,
    1400,
    { type: 'person', bbox: [100, 100, 900, 950] },
  );
  assert.equal(plan.candidates.length, 1);
  assert.equal(plan.candidates[0]!.subcategory, 'high-low-dress');
  assert.deepEqual(plan.candidates[0]!.garmentAttributes, {
    hemShape: 'high-low',
    hemLandmark: 'upper-thigh',
    backHemLandmark: 'ankle',
    slit: 'both-sides',
    slitLandmark: 'upper-thigh',
  });
});

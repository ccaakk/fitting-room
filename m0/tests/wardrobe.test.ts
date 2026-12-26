import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import {
  applicableGarmentAttributeFields,
  canReconstructOccludedGarment,
  defaultSockLengthOf,
  describeGarmentAttributesEn,
  describeGarmentShapeInstructionsEn,
  filterGarmentAttributesByCategory,
  normalizeGarmentLayerAttributes,
  parseGarmentAttributes,
  requiresStrongOcclusionEvidence,
  resolveLayerProfile,
  sockLayerRankOf,
} from '../src/garment-attributes.ts';
import {
  categoryOfSubcategory,
  describeGarmentDetail,
  findGroupOfSubcategory,
  findSubcategory,
  GARMENT_TAXONOMY,
  isAccessoryCategory,
  isCostumeCompanionCategory,
  isDressCompanionCategory,
  isFrontShapeStale,
  isSubcategoryFemaleOnly,
  isSubcategorySuitableForGender,
  isWardrobeSlot,
  normalizeWardrobeInput,
  queryWardrobe,
  restoreWardrobeItem,
  validateWardrobeImageChanges,
  validateWardrobeImages,
  WardrobeStore,
  wardrobeDisplayName,
  type WardrobeItem,
} from '../src/wardrobe.ts';

async function jpeg(color = '#123456'): Promise<Buffer> {
  return sharp({ create: { width: 16, height: 16, channels: 3, background: color } }).jpeg().toBuffer();
}

async function imageFiles(details = 0): Promise<{ front: Buffer; back: Buffer; details: Buffer[] }> {
  return {
    front: await jpeg(),
    back: await jpeg(),
    details: await Promise.all(Array.from({ length: details }, () => jpeg())),
  };
}

test('taxonomy maps subcategories to provider categories', () => {
  assert.equal(categoryOfSubcategory('tshirt'), 'tops');
  assert.equal(categoryOfSubcategory('outerwear'), 'outwear');
  assert.equal(categoryOfSubcategory('jeans'), 'bottoms');
  assert.equal(categoryOfSubcategory('skirt'), 'bottoms');
  assert.equal(categoryOfSubcategory('dress'), 'dresses');
  // 戏服 / Cosplay 归到独立的整套造型大类，不借用连衣裙。
  assert.equal(categoryOfSubcategory('costume'), 'costume');
  assert.equal(findGroupOfSubcategory('costume')?.id, 'costumes');
  assert.equal(findSubcategory('costume')?.name, '戏服 / Cosplay');
  // 整套造型已含衣服、鞋袜、帽子、首饰、围巾、领带和假发，只有包、眼镜和假发可以另搭。
  assert.equal(isCostumeCompanionCategory('bags'), true);
  assert.equal(isCostumeCompanionCategory('glasses'), true);
  assert.equal(isCostumeCompanionCategory('wigs'), true);
  for (const category of ['tops', 'outwear', 'bottoms', 'dresses', 'costume', 'socks', 'shoes', 'hats', 'earrings', 'necklaces', 'scarves', 'ties'] as const) {
    assert.equal(isCostumeCompanionCategory(category), false, category);
  }
  // 假发：独立配饰大类，整顶假发归到 wigs。
  assert.equal(categoryOfSubcategory('wig'), 'wigs');
  assert.equal(findGroupOfSubcategory('wig')?.id, 'wigs');
  assert.equal(findGroupOfSubcategory('wig')?.accessory, true);
  assert.equal(findSubcategory('wig')?.name, '整顶假发');
  assert.equal(applicableGarmentAttributeFields('wigs').length, 0);
  // 鞋：6 个具体鞋型 + 保留的 shoes 兜底，category 都是 shoes（互斥、连衣裙搭配、无蓝图不变）。
  for (const id of ['sneakers', 'leather-shoes', 'boots', 'heels', 'sandals', 'slippers', 'shoes']) {
    assert.equal(categoryOfSubcategory(id), 'shoes');
    assert.equal(findGroupOfSubcategory(id)?.id, 'shoes');
  }
  assert.equal(findSubcategory('shoes')?.name, '其他鞋');
  assert.throws(() => categoryOfSubcategory('unknown'), /未知/);

  assert.equal(findGroupOfSubcategory('outerwear')?.id, 'tops');
  assert.equal(findSubcategory('jeans')?.name, '牛仔裤');
  assert.ok(GARMENT_TAXONOMY.every((group) => group.subcategories.length > 0));

  // 配饰大类。
  assert.equal(categoryOfSubcategory('cap'), 'hats');
  assert.equal(categoryOfSubcategory('backpack'), 'bags');
  assert.equal(categoryOfSubcategory('sunglasses'), 'glasses');
  assert.equal(categoryOfSubcategory('scarf'), 'scarves');
  assert.equal(categoryOfSubcategory('tie'), 'ties');
  assert.equal(findSubcategory('tie')?.name, '领带');
  assert.equal(findGroupOfSubcategory('tie')?.id, 'ties');
  assert.equal(categoryOfSubcategory('socks'), 'socks');
  assert.equal(categoryOfSubcategory('crew-socks'), 'socks');
  assert.equal(categoryOfSubcategory('knee-high-socks'), 'socks');
  assert.equal(categoryOfSubcategory('stockings'), 'socks');
  assert.equal(categoryOfSubcategory('tights'), 'socks');
  assert.equal(findGroupOfSubcategory('tights')?.id, 'socks');
  assert.equal(findSubcategory('tights')?.name, '连裤袜');
  assert.equal(categoryOfSubcategory('necklace'), 'necklaces');
  assert.equal(categoryOfSubcategory('earrings'), 'earrings');
  assert.equal(findGroupOfSubcategory('earrings')?.id, 'jewelry');
  assert.equal(findGroupOfSubcategory('necklace')?.accessory, true);
  assert.ok(['hats', 'bags', 'glasses', 'scarves', 'ties', 'socks', 'necklaces', 'earrings'].every((category) =>
    isAccessoryCategory(category as never),
  ));
  assert.equal(isAccessoryCategory('tops'), false);
  assert.equal(isAccessoryCategory('shoes'), false);
  assert.equal(isAccessoryCategory('dresses'), false);

  // 连衣裙可同选配饰（含袜子）和鞋，不能同上装/外套/下装/整套搭配/另一条连衣裙。
  assert.ok(['hats', 'bags', 'glasses', 'scarves', 'ties', 'socks', 'necklaces', 'earrings', 'shoes'].every((category) =>
    isDressCompanionCategory(category as never),
  ));
  assert.ok(['tops', 'outwear', 'bottoms', 'dresses', 'tops_and_bottoms'].every((category) =>
    !isDressCompanionCategory(category as never),
  ));
});

test('sock layering ranks by explicit sock length or subcategory default', () => {
  assert.equal(defaultSockLengthOf('tights'), 'waist');
  assert.equal(defaultSockLengthOf('stockings'), 'over-knee');
  assert.equal(defaultSockLengthOf('knee-high-socks'), 'knee');
  assert.equal(defaultSockLengthOf('crew-socks'), 'mid-calf');
  assert.equal(defaultSockLengthOf('socks'), 'ankle');
  assert.equal(defaultSockLengthOf('tshirt'), undefined);

  assert.equal(sockLayerRankOf('tights'), 5);
  assert.equal(sockLayerRankOf('socks'), 1);
  // 显式筒长覆盖细分缺省。
  assert.equal(sockLayerRankOf('socks', { sockLength: 'over-knee' }), 4);
  assert.equal(sockLayerRankOf('tights', { sockLength: 'no-show' }), 0);
  // 未知细分/无属性排在可选的最外层。
  assert.equal(sockLayerRankOf(undefined), -1);
  assert.equal(sockLayerRankOf('tshirt'), -1);
  assert.ok(sockLayerRankOf('tights') > sockLayerRankOf('crew-socks'));
});

test('occlusion attributes keep occluder and confidence only when occluded', () => {
  const parsed = parseGarmentAttributes({
    occluded: true,
    occludedBy: '  scarf ',
    occlusionConfidence: 'strong',
    visibleParts: ['collar'],
  });
  assert.deepEqual(parsed, {
    occluded: true,
    occludedBy: 'scarf',
    occlusionConfidence: 'strong',
    visibleParts: ['collar'],
  });

  // 没标遮挡时丢弃遮挡物与置信度；非法置信度也丢弃。
  assert.deepEqual(parseGarmentAttributes({ occludedBy: 'scarf', occlusionConfidence: 'strong' }), undefined);
  assert.deepEqual(parseGarmentAttributes({ occluded: true, occlusionConfidence: 'certain' }), { occluded: true });
  // 遮挡物截断到长度上限。
  const long = parseGarmentAttributes({ occluded: true, occludedBy: 'x'.repeat(80) });
  assert.equal(long?.occludedBy?.length, 40);
  // 通用元信息按品类裁剪时保留。
  const filtered = filterGarmentAttributesByCategory(
    { occluded: true, occludedBy: 'tie', occlusionConfidence: 'weak', fit: 'loose' },
    'scarves',
  );
  assert.deepEqual(filtered, { occluded: true, occludedBy: 'tie', occlusionConfidence: 'weak' });
});

test('occlusion completion rules require strong evidence only for outerwear and bottoms', () => {
  assert.equal(requiresStrongOcclusionEvidence('outwear'), true);
  assert.equal(requiresStrongOcclusionEvidence('bottoms'), true);
  assert.equal(requiresStrongOcclusionEvidence('tops'), false);
  assert.equal(requiresStrongOcclusionEvidence('dresses'), false);
  assert.equal(requiresStrongOcclusionEvidence(undefined), false);

  assert.equal(canReconstructOccludedGarment({ occluded: true }, 'tops'), true);
  assert.equal(canReconstructOccludedGarment({ occluded: true, occlusionConfidence: 'weak' }, 'tops'), true);
  assert.equal(canReconstructOccludedGarment({ occluded: true, occlusionConfidence: 'weak' }, 'outwear'), false);
  assert.equal(canReconstructOccludedGarment({ occluded: true }, 'bottoms'), false);
  assert.equal(canReconstructOccludedGarment({ occluded: true, occlusionConfidence: 'strong' }, 'bottoms'), true);
  assert.equal(canReconstructOccludedGarment({ occlusionConfidence: 'strong' }, 'tops'), false);
  assert.equal(canReconstructOccludedGarment(undefined, 'outwear'), false);
});

test('garment detail appends fit attributes when present', () => {
  assert.equal(describeGarmentDetail('shirt', '白色'), 'a shirt in "白色"');
  assert.equal(
    describeGarmentDetail('shirt', '白色', { fit: 'loose', silhouette: 'boxy', hemLandmark: 'hip', sleeveLength: 'long' }),
    'a shirt in "白色", loose fit, boxy cut, hem ends at the hip, long sleeves',
  );
  assert.equal(describeGarmentDetail('knit', 'beige', { layer: 0, occluded: true }), 'a beige knitwear');
  // 补全说明只用于单品图重生成，不进入单品描述。
  assert.equal(
    describeGarmentDetail('shirt', '白色', { occluded: true, reconstructionHint: '不要羊毛内衬' }),
    'a shirt in "白色"',
  );
  // 围巾 / 领带尺寸短语追加在颜色之后。
  assert.equal(
    describeGarmentDetail('scarf', '灰色', { scarfLength: 'knee', scarfWidth: 'wide' }),
    'a scarf in "灰色", ends reach the knee, wide width',
  );
  assert.equal(
    describeGarmentDetail('tie', '藏青', { tieWidth: 'skinny', tieLength: 'long' }),
    'a tie in "藏青", skinny width, tip ends below the waistband',
  );
});

test('costume full looks have no single-garment shape attributes', () => {
  // 整套造型是一整身 look，没有单件下摆/袖长/版型；旧数据里残留的版型字段会被过滤掉。
  assert.deepEqual(applicableGarmentAttributeFields('costume'), []);
  assert.deepEqual(applicableGarmentAttributeFields('wigs'), []);
  assert.equal(
    filterGarmentAttributesByCategory(
      { fit: 'loose', silhouette: 'a-line', hemLandmark: 'knee', sleeveLength: 'long', cuffLandmark: 'wrist', drape: 'medium' },
      'costume',
    ),
    undefined,
  );
  // 通用元信息（遮挡、可见部位）仍然保留。
  assert.deepEqual(
    filterGarmentAttributesByCategory({ fit: 'loose', hemLandmark: 'knee', occluded: true }, 'costume'),
    { occluded: true },
  );
});

test('scarf and tie size attributes are parsed, filtered and described per category', () => {
  assert.deepEqual(applicableGarmentAttributeFields('scarves'), ['scarfLength', 'scarfWidth']);
  assert.deepEqual(applicableGarmentAttributeFields('ties'), ['tieWidth', 'tieLength']);
  assert.deepEqual(applicableGarmentAttributeFields('hats'), []);

  assert.deepEqual(
    parseGarmentAttributes({ scarfLength: 'knee', scarfWidth: 'oversized', tieWidth: 'bogus', tieLength: 'long' }),
    { scarfLength: 'knee', scarfWidth: 'oversized', tieLength: 'long' },
  );
  assert.deepEqual(parseGarmentAttributes({ scarfLength: 'ankle', scarfWidth: 'narrow' }), {
    scarfLength: 'ankle',
    scarfWidth: 'narrow',
  });
  assert.deepEqual(parseGarmentAttributes({ tieWidth: 'standard', tieLength: 'short' }), {
    tieWidth: 'standard',
    tieLength: 'short',
  });

  // 只保留对应品类的尺寸字段；围巾 / 披肩保留围巾字段，领带保留领带字段。
  assert.deepEqual(
    filterGarmentAttributesByCategory(
      { scarfLength: 'hip', scarfWidth: 'medium', tieWidth: 'wide', fit: 'loose', occluded: true },
      'scarves',
    ),
    { scarfLength: 'hip', scarfWidth: 'medium', occluded: true },
  );
  assert.deepEqual(
    filterGarmentAttributesByCategory({ scarfLength: 'hip', tieWidth: 'skinny', tieLength: 'long' }, 'ties'),
    { tieWidth: 'skinny', tieLength: 'long' },
  );
  // 其他品类不保留围巾 / 领带字段。
  assert.deepEqual(filterGarmentAttributesByCategory({ scarfLength: 'hip', fit: 'loose' }, 'tops'), { fit: 'loose' });
  assert.equal(filterGarmentAttributesByCategory({ scarfLength: 'hip', tieWidth: 'wide' }, 'hats'), undefined);

  // 保存前规范化：围巾 / 披肩 / 领带保留各自尺寸，丢掉版型与层次字段。
  assert.deepEqual(
    normalizeWardrobeInput({
      subcategory: 'scarf',
      garmentAttributes: { scarfLength: 'knee', scarfWidth: 'wide', fit: 'loose', layer: 2 },
    }).garmentAttributes,
    { scarfLength: 'knee', scarfWidth: 'wide' },
  );
  assert.deepEqual(
    normalizeWardrobeInput({
      subcategory: 'shawl',
      garmentAttributes: { scarfLength: 'floor', scarfWidth: 'oversized', drape: 'fluid' },
    }).garmentAttributes,
    { scarfLength: 'floor', scarfWidth: 'oversized' },
  );
  assert.deepEqual(
    normalizeWardrobeInput({
      subcategory: 'tie',
      garmentAttributes: { tieWidth: 'wide', tieLength: 'standard', silhouette: 'straight' },
    }).garmentAttributes,
    { tieWidth: 'wide', tieLength: 'standard' },
  );

  // 英文短语。
  assert.equal(describeGarmentAttributesEn({ scarfLength: 'knee', scarfWidth: 'wide' }), 'ends reach the knee, wide width');
  assert.equal(
    describeGarmentAttributesEn({ tieWidth: 'skinny', tieLength: 'long' }),
    'skinny width, tip ends below the waistband',
  );

  // 形状整句：围巾长度以自然垂挂为基准；领带长度说明松垮系法的下移。
  const scarfLines = describeGarmentShapeInstructionsEn({ scarfLength: 'knee', scarfWidth: 'narrow' });
  assert.ok(scarfLines.some((line) => /worn hanging freely from the neck, its ends reach the knee/.test(line)));
  assert.ok(scarfLines.some((line) => /a slim strip of fabric, only a little wider than a necktie/.test(line)));
  const tieLines = describeGarmentShapeInstructionsEn({ tieWidth: 'skinny', tieLength: 'long' });
  assert.ok(tieLines.some((line) => /a skinny tie: a narrow blade/.test(line)));
  assert.ok(tieLines.some((line) => /the tip ends below the waistband/.test(line)));
  assert.ok(tieLines.some((line) => /worn loose with the knot lowered/.test(line)));
});

test('shoe attributes are parsed, filtered and described per category', () => {
  assert.deepEqual(applicableGarmentAttributeFields('shoes'), ['heelHeight', 'bootShaftHeight']);

  assert.deepEqual(
    parseGarmentAttributes({ heelHeight: 'high', bootShaftHeight: 'knee', fit: 'loose', silhouette: 'bogus' }),
    { heelHeight: 'high', bootShaftHeight: 'knee', fit: 'loose' },
  );
  assert.deepEqual(parseGarmentAttributes({ heelHeight: 'bogus', bootShaftHeight: 'mid' }), undefined);

  // 鞋只保留鞋跟高度和靴筒高度，服装字段丢掉；其他品类不保留鞋类字段。
  assert.deepEqual(
    filterGarmentAttributesByCategory(
      { heelHeight: 'high', bootShaftHeight: 'knee', fit: 'loose', sockLength: 'ankle', occluded: true },
      'shoes',
    ),
    { heelHeight: 'high', bootShaftHeight: 'knee', occluded: true },
  );
  assert.deepEqual(filterGarmentAttributesByCategory({ heelHeight: 'flat', fit: 'loose' }, 'tops'), { fit: 'loose' });

  // 保存前规范化：靴子保留鞋类属性，丢掉版型与层次字段。
  assert.deepEqual(
    normalizeWardrobeInput({
      subcategory: 'boots',
      garmentAttributes: { heelHeight: 'low', bootShaftHeight: 'mid-calf', fit: 'loose', layer: 0 },
    }).garmentAttributes,
    { heelHeight: 'low', bootShaftHeight: 'mid-calf' },
  );

  // 英文短语。
  assert.equal(
    describeGarmentAttributesEn({ heelHeight: 'high', bootShaftHeight: 'knee' }),
    'high heel, knee-high boot shaft',
  );

  // 形状整句：鞋跟高度说明离地程度，靴筒高度说明上沿落点。
  const shoeLines = describeGarmentShapeInstructionsEn({ heelHeight: 'high', bootShaftHeight: 'knee' });
  assert.ok(shoeLines.some((line) => /It has a high heel about 8–10 cm high/.test(line)));
  assert.ok(shoeLines.some((line) => /The boot shaft ends at the knee, just below the kneecap/.test(line)));
});

test('wardrobe input keeps, omits and clears garment attributes', () => {
  assert.deepEqual(
    normalizeWardrobeInput({ subcategory: 'shirt', garmentAttributes: { fit: 'loose', layer: 0, junk: 'x' } }).garmentAttributes,
    { fit: 'loose', layer: 0 },
  );
  assert.deepEqual(
    normalizeWardrobeInput({
      subcategory: 'shirt',
      garmentAttributes: { occluded: true, reconstructionHint: '  纯白\n 衬衫  ' },
    }).garmentAttributes,
    { occluded: true, reconstructionHint: '纯白 衬衫' },
  );
  const longHint = normalizeWardrobeInput({
    subcategory: 'shirt',
    garmentAttributes: { occluded: true, reconstructionHint: '衬'.repeat(250) },
  }).garmentAttributes;
  assert.equal(longHint?.reconstructionHint?.length, 200);
  // 没带这个键时保持 undefined（编辑时保留原值）。
  assert.equal(Object.prototype.hasOwnProperty.call(normalizeWardrobeInput({ subcategory: 'shirt' }), 'garmentAttributes'), false);
  // 显式 null 表示清空；没有任何合法字段的对象也按清空处理。
  assert.equal(normalizeWardrobeInput({ subcategory: 'shirt', garmentAttributes: null }).garmentAttributes, null);
  assert.equal(normalizeWardrobeInput({ subcategory: 'shirt', garmentAttributes: { fit: 'bogus' } }).garmentAttributes, null);
});

test('garment layer capability parses, defaults and normalizes compatibly', () => {
  // 旧数据只有单层：视作只能穿这一层。
  assert.deepEqual(resolveLayerProfile({ layer: 1 }, 'tops'), { allowed: [1], preferred: 1 });
  assert.deepEqual(resolveLayerProfile(undefined, 'tops'), { allowed: [0], preferred: 0 });
  assert.deepEqual(resolveLayerProfile(undefined, 'outwear'), { allowed: [2], preferred: 2 });
  assert.equal(resolveLayerProfile({ layer: 2 }, 'bottoms'), undefined);

  // 多层能力去重升序；优先层不在集合里时回落到品类默认或最高层。
  assert.deepEqual(
    parseGarmentAttributes({ layer: 2, layers: ['2', 1, 2, 9] }),
    { layer: 2, layers: [1, 2] },
  );
  assert.deepEqual(resolveLayerProfile({ layer: 2, layers: [1, 2] }, 'outwear'), {
    allowed: [1, 2],
    preferred: 2,
  });
  assert.deepEqual(resolveLayerProfile({ layers: [1, 2] }, 'tops'), {
    allowed: [1, 2],
    preferred: 2,
  });
  assert.deepEqual(resolveLayerProfile({ layer: 2, layers: [0, 1] }, 'tops'), {
    allowed: [0, 1],
    preferred: 0,
  });
  // 单元素 layers 收敛成旧 layer 写法。
  assert.deepEqual(parseGarmentAttributes({ layer: 2, layers: [1] }), { layer: 1 });

  // 保存前规范化：非上装清掉层次，上装单层只写 layer，多层写 layers + layer。
  assert.deepEqual(
    normalizeGarmentLayerAttributes({ layer: 2, layers: [1, 2], fit: 'loose' }, 'tops'),
    { layer: 2, layers: [1, 2], fit: 'loose' },
  );
  assert.deepEqual(normalizeGarmentLayerAttributes({ layer: 1, layers: [1] }, 'tops'), { layer: 1 });
  assert.deepEqual(
    normalizeGarmentLayerAttributes({ layer: 2, layers: [1, 2], fit: 'loose' }, 'bottoms'),
    { fit: 'loose' },
  );
  // 没有层次字段时保留品类默认语义，不主动注入 layer。
  assert.deepEqual(normalizeGarmentLayerAttributes({ fit: 'loose' }, 'tops'), { fit: 'loose' });
  // 袜类只保留筒长 / 透感 / 款式；其他品类的袜类字段和配饰的版型字段都会被丢掉。
  assert.deepEqual(
    normalizeGarmentLayerAttributes(
      { sockLength: 'waist', sockSheerness: 'sheer', sockStyle: 'plain', fit: 'loose', layer: 0 },
      'socks',
    ),
    { sockLength: 'waist', sockSheerness: 'sheer', sockStyle: 'plain' },
  );
  assert.deepEqual(normalizeGarmentLayerAttributes({ fit: 'loose', sockLength: 'ankle' }, 'bottoms'), { fit: 'loose' });
  assert.equal(normalizeGarmentLayerAttributes({ fit: 'loose', sockLength: 'ankle' }, 'hats'), undefined);
  assert.deepEqual(
    normalizeWardrobeInput({
      subcategory: 'tights',
      garmentAttributes: { sockLength: 'waist', sockSheerness: 'sheer', fit: 'loose' },
    }).garmentAttributes,
    { sockLength: 'waist', sockSheerness: 'sheer' },
  );

  // 层次不进入版型描述，不会改变单品图/正面版型文本。
  assert.equal(describeGarmentAttributesEn({ layer: 2, layers: [1, 2] }), '');

  // 衣柜保存时规范化层次：多层保留、非上装丢弃。
  assert.deepEqual(
    normalizeWardrobeInput({
      subcategory: 'knit',
      garmentAttributes: { layers: [2, 1, 2], layer: 0, fit: 'loose' },
    }).garmentAttributes,
    { layer: 2, layers: [1, 2], fit: 'loose' },
  );
  assert.deepEqual(
    normalizeWardrobeInput({ subcategory: 'jeans', garmentAttributes: { layer: 2, fit: 'loose' } }).garmentAttributes,
    { fit: 'loose' },
  );
});

test('front shape text tracks whether the front image matches edited attributes', async () => {
  assert.deepEqual(describeGarmentShapeInstructionsEn(undefined), []);
  const lines = describeGarmentShapeInstructionsEn({ fit: 'oversized', silhouette: 'boxy', hemLandmark: 'hip' });
  assert.ok(lines.some((line) => /deliberately oversized/.test(line)));
  assert.ok(lines.some((line) => /hip bone/.test(line)));
  const sockLines = describeGarmentShapeInstructionsEn({
    sockLength: 'waist',
    sockSheerness: 'sheer',
    sockStyle: 'fishnet',
  });
  assert.ok(sockLines.some((line) => /from the waist down to the toes/.test(line)));
  assert.ok(sockLines.some((line) => /sheer and translucent/.test(line)));
  assert.ok(sockLines.some((line) => /fishnet/.test(line)));

  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-shape-'));
  try {
    const store = new WardrobeStore(dir);
    const created = await store.add(
      { subcategory: 'shirt', garmentAttributes: { fit: 'loose', hemLandmark: 'hip' } },
      await imageFiles(0),
    );
    assert.equal(isFrontShapeStale(created), false);
    assert.equal(created.frontShapeText, 'loose fit, hem ends at the hip');

    // 只改版型不换正面图 → 过期。
    const edited = await store.update(created.id, {
      subcategory: 'shirt',
      garmentAttributes: { fit: 'oversized', hemLandmark: 'hip' },
    });
    assert.equal(isFrontShapeStale(edited!), true);

    // 重新生成正面图并保存 → 同步。
    const regen = await store.update(created.id, { subcategory: 'shirt' }, { front: await jpeg('#abcdef') });
    assert.equal(isFrontShapeStale(regen!), false);
    assert.equal(regen!.frontShapeText, 'oversized fit, hem ends at the hip');

    // 旧数据没有 frontShapeText 时不提示过期。
    assert.equal(isFrontShapeStale({ garmentAttributes: { fit: 'oversized' } }), false);

    // 围巾只改尺寸（不改正面图）→ 过期；没有尺寸字段的旧围巾不会误报。
    const scarf = await store.add(
      { subcategory: 'scarf', garmentAttributes: { scarfLength: 'hip', scarfWidth: 'medium' } },
      await imageFiles(0),
    );
    assert.equal(isFrontShapeStale(scarf), false);
    assert.equal(scarf.frontShapeText, 'ends reach the hip, medium width');
    const resized = await store.update(scarf.id, {
      subcategory: 'scarf',
      garmentAttributes: { scarfLength: 'knee', scarfWidth: 'medium' },
    });
    assert.equal(isFrontShapeStale(resized!), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('garment detail produces English prompt fragments', () => {
  assert.equal(describeGarmentDetail('tshirt'), 'a T-shirt');
  assert.equal(describeGarmentDetail('jeans', 'black'), 'a black jeans');
  assert.match(describeGarmentDetail('dress', '藏青'), /in "藏青"/);
  assert.equal(describeGarmentDetail('unknown'), 'a garment');
  assert.equal(describeGarmentDetail('cap', 'black'), 'a black baseball cap');
  assert.equal(describeGarmentDetail('sunglasses'), 'a pair of sunglasses');
  assert.equal(describeGarmentDetail('sunglasses', 'black'), 'a black pair of sunglasses');
  assert.equal(describeGarmentDetail('earrings', '黑色'), 'a pair of earrings in "黑色"');
  assert.equal(describeGarmentDetail('socks'), 'a pair of socks');
  assert.equal(describeGarmentDetail('stockings'), 'a pair of stockings');
  assert.equal(describeGarmentDetail('tights'), 'a pair of tights');
  assert.equal(describeGarmentDetail('shoes'), 'a pair of shoes');
  assert.equal(describeGarmentDetail('sneakers', 'black'), 'a black pair of sneakers');
  assert.equal(describeGarmentDetail('leather-shoes', '黑色'), 'a pair of leather shoes in "黑色"');
  assert.equal(describeGarmentDetail('boots', '黑色'), 'a pair of boots in "黑色"');
  assert.equal(describeGarmentDetail('heels', 'black'), 'a black pair of high heels');
  assert.equal(
    describeGarmentDetail('tights', '肉色', { sockLength: 'waist', sockSheerness: 'sheer', sockStyle: 'plain' }),
    'a pair of tights in "肉色", worn from the waist to the toes, sheer and translucent, with the skin showing through, plain solid colour',
  );
});

test('wardrobe display name prefers brand and model', () => {
  assert.equal(wardrobeDisplayName({ brand: 'UNIQLO', model: '455359', subcategory: 'tshirt' }), 'UNIQLO 455359');
  assert.equal(wardrobeDisplayName({ brand: 'UNIQLO', subcategory: 'tshirt' }), 'UNIQLO');
  assert.equal(wardrobeDisplayName({ subcategory: 'jeans' }), '牛仔裤');
});

test('wardrobe input validation rejects bad fields', () => {
  assert.throws(() => normalizeWardrobeInput({}), /品类/);
  assert.throws(() => normalizeWardrobeInput({ subcategory: 'unknown' }), /未知/);
  assert.throws(() => normalizeWardrobeInput({ subcategory: 'tshirt', link: 'javascript:x' }), /http/);
  assert.throws(() => normalizeWardrobeInput({ subcategory: 'tshirt', brand: 'x'.repeat(61) }), /60/);

  const ok = normalizeWardrobeInput({
    subcategory: 'tshirt',
    brand: '  UNIQLO  ',
    link: 'https://example.com/item',
    notes: '',
  });
  assert.equal(ok.brand, 'UNIQLO');
  assert.equal(ok.link, 'https://example.com/item');
  assert.equal(ok.notes, undefined);
});

test('wardrobe image validation requires front, back is optional', async () => {
  assert.throws(
    () => validateWardrobeImages({ front: Buffer.alloc(0), back: Buffer.from('x') }),
    /正面/,
  );
  assert.throws(
    () => validateWardrobeImages({ front: Buffer.alloc(0) }),
    /正面/,
  );
  assert.throws(
    () => validateWardrobeImages({ front: Buffer.from('x'), back: Buffer.alloc(0) }),
    /背面/,
  );
  assert.throws(
    () => validateWardrobeImages({ front: Buffer.from('x'), back: Buffer.from('x'), details: Array(5).fill(Buffer.from('x')) }),
    /细节图最多/,
  );
  // 背面图缺省也能通过，细节 4 张仍允许。
  validateWardrobeImages({ front: Buffer.from('x') });
  validateWardrobeImages({ front: Buffer.from('x'), details: [Buffer.from('x')] });
  validateWardrobeImages(await imageFiles(4));
});

test('wardrobe slots are whitelisted', () => {
  assert.equal(isWardrobeSlot('front'), true);
  assert.equal(isWardrobeSlot('back'), true);
  assert.equal(isWardrobeSlot('source'), true);
  assert.equal(isWardrobeSlot('detail-1'), true);
  assert.equal(isWardrobeSlot('detail-4'), true);
  assert.equal(isWardrobeSlot('detail-5'), false);
  assert.equal(isWardrobeSlot('detail-0'), false);
  assert.equal(isWardrobeSlot('../items'), false);
});

test('wardrobe image changes validate slots, types and front removal', () => {
  validateWardrobeImageChanges({ front: Buffer.from('x'), back: null, 'detail-4': Buffer.from('y') });
  assert.throws(() => validateWardrobeImageChanges({ 'detail-5': Buffer.from('x') }), /未知的图片槽位/);
  assert.throws(() => validateWardrobeImageChanges({ '../items': Buffer.from('x') } as never), /未知的图片槽位/);
  assert.throws(() => validateWardrobeImageChanges({ front: null }), /正面图不能删除/);
  assert.throws(() => validateWardrobeImageChanges({ back: Buffer.alloc(0) }), /不能为空/);
  assert.throws(() => validateWardrobeImageChanges({ back: 'not-a-buffer' as unknown as Buffer }), /图片数据不正确/);
  assert.throws(() => validateWardrobeImageChanges({ details: Buffer.from('x') } as never), /未知的图片槽位/);
});

test('wardrobe store updates metadata and image slots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-update-'));
  try {
    const store = new WardrobeStore(dir);
    const created = await store.add(
      { subcategory: 'tshirt', brand: 'UNIQLO', model: '455359', color: 'black', notes: '纯棉' },
      await imageFiles(2),
    );
    const oldFrontPath = store.resolveImage(created.id, 'front')!;
    const oldBackPath = store.resolveImage(created.id, 'back')!;
    const oldDetail1Path = store.resolveImage(created.id, 'detail-1')!;
    const oldDetail2Path = store.resolveImage(created.id, 'detail-2')!;
    const oldFrontBytes = readFileSync(oldFrontPath);
    const oldDetail1Bytes = readFileSync(oldDetail1Path);
    const oldDetail2Bytes = readFileSync(oldDetail2Path);

    const newFront = await jpeg('#ff0000');
    const newDetail2 = await jpeg('#00ff00');
    const newDetail4 = await jpeg('#0000ff');
    const updated = await store.update(
      created.id,
      { subcategory: 'dress', brand: '  ', model: '', color: '黑色', notes: '' },
      { front: newFront, back: null, 'detail-2': newDetail2, 'detail-4': newDetail4 },
    );
    assert.ok(updated);
    assert.equal(updated.id, created.id);
    assert.equal(updated.createdAt, created.createdAt);
    assert.equal(updated.category, 'dresses');
    assert.equal(updated.subcategory, 'dress');
    assert.equal(updated.brand, undefined);
    assert.equal(updated.model, undefined);
    assert.equal(updated.notes, undefined);
    assert.equal(updated.color, '黑色');
    assert.ok(updated.updatedAt);
    assert.equal(updated.images.back, undefined);
    assert.ok(updated.images['detail-1']);
    assert.ok(updated.images['detail-2']);
    assert.equal(updated.images['detail-3'], undefined);
    assert.ok(updated.images['detail-4']);

    // 替换后的文件字节变化；移除的背面文件被删除；未改的细节 1 保留。
    assert.notDeepEqual(readFileSync(store.resolveImage(created.id, 'front')!), oldFrontBytes);
    assert.equal(existsSync(oldBackPath), false);
    assert.equal(existsSync(oldDetail2Path), true);
    assert.notDeepEqual(readFileSync(oldDetail2Path), oldDetail2Bytes);
    assert.deepEqual(readFileSync(oldDetail1Path), oldDetail1Bytes);
    assert.ok(existsSync(join(dir, 'images', created.id, 'detail-4.jpg')));

    // 连续快速更新的 updatedAt 严格递增，保证图片缓存参数会变化。
    const second = await store.update(created.id, { subcategory: 'dress', brand: 'ZARA' }, {});
    assert.ok(second);
    assert.ok(Date.parse(second.updatedAt!) > Date.parse(updated.updatedAt!));
    assert.equal(second.brand, 'ZARA');

    const reloaded = new WardrobeStore(dir);
    const persisted = reloaded.get(created.id);
    assert.equal(persisted?.category, 'dresses');
    assert.equal(persisted?.brand, 'ZARA');
    assert.equal(persisted?.updatedAt, second.updatedAt);
    assert.equal(persisted?.images.back, undefined);
    assert.ok(persisted?.images['detail-4']);

    // 不存在的条目返回 undefined，不写任何东西。
    assert.equal(await store.update('wd-missing', { subcategory: 'tshirt' }, {}), undefined);

    // 非法变更在碰磁盘前拒绝，状态和文件保持原样。
    const before = readFileSync(store.resolveImage(created.id, 'front')!);
    await assert.rejects(store.update(created.id, { subcategory: 'tshirt' }, { front: null }), /正面图不能删除/);
    await assert.rejects(
      store.update(created.id, { subcategory: 'tshirt' }, { 'detail-5': await jpeg() }),
      /未知的图片槽位/,
    );
    await assert.rejects(store.update(created.id, { subcategory: 'unknown' }, {}), /未知的衣服品类/);
    assert.deepEqual(readFileSync(store.resolveImage(created.id, 'front')!), before);
    assert.equal(store.get(created.id)?.category, 'dresses');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wardrobe store rolls back image changes when saving JSON fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-rollback-'));
  try {
    const store = new WardrobeStore(dir);
    const created = await store.add(
      { subcategory: 'tshirt', brand: 'UNIQLO' },
      await imageFiles(1),
    );
    const frontPath = store.resolveImage(created.id, 'front')!;
    const oldFront = readFileSync(frontPath);
    const newFront = await jpeg('#00ff00');
    const newDetail4 = await jpeg('#0000ff');
    const itemsFile = join(dir, 'items.json');

    // 把 items.json 换成同名目录，让最后的原子写入失败。
    rmSync(itemsFile, { force: true });
    mkdirSync(itemsFile);
    await assert.rejects(
      store.update(created.id, { subcategory: 'dress' }, { front: newFront, 'detail-4': newDetail4 }),
    );

    // 覆盖的正面图恢复为旧字节，新建的细节 4 被删除，内存状态未变。
    assert.deepEqual(readFileSync(frontPath), oldFront);
    assert.equal(existsSync(join(dir, 'images', created.id, 'detail-4.jpg')), false);
    assert.equal(store.get(created.id)?.subcategory, 'tshirt');
    assert.equal(store.get(created.id)?.updatedAt, undefined);
    assert.equal(store.resolveImage(created.id, 'detail-4'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wardrobe store removes many items once and reports missing ids', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-remove-many-'));
  try {
    const store = new WardrobeStore(dir);
    const a = await store.add({ subcategory: 'tshirt', brand: 'A' }, await imageFiles(1));
    const b = await store.add({ subcategory: 'jeans', brand: 'B' }, await imageFiles(0));
    const c = await store.add({ subcategory: 'shoes', brand: 'C' }, await imageFiles(0));

    const result = store.removeMany([b.id, 'wd-missing', b.id, a.id]);
    assert.deepEqual(result.deleted, [b.id, a.id]);
    assert.deepEqual(result.missing, ['wd-missing']);

    assert.equal(store.get(a.id), undefined);
    assert.equal(store.get(b.id), undefined);
    assert.ok(store.get(c.id));
    assert.equal(existsSync(join(dir, 'images', a.id)), false);
    assert.equal(existsSync(join(dir, 'images', b.id)), false);
    assert.ok(existsSync(join(dir, 'images', c.id)));

    const reloaded = new WardrobeStore(dir);
    assert.deepEqual(reloaded.list().map((item) => item.id), [c.id]);

    // 重试同一批 id 幂等：全部归入 missing，不改变数据。
    const retry = store.removeMany([a.id, b.id]);
    assert.deepEqual(retry, { deleted: [], missing: [a.id, b.id] });
    assert.deepEqual(new WardrobeStore(dir).list().map((item) => item.id), [c.id]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wardrobe store persists, resolves and removes items', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-store-'));
  try {
    const store = new WardrobeStore(dir);
    assert.deepEqual(store.list(), []);

    const item = await store.add(
      { subcategory: 'jeans', brand: 'Levi', model: '501', color: 'black' },
      await imageFiles(2),
    );
    assert.equal(item.category, 'bottoms');
    // 临时目录在 m0 之外，路径会存成绝对路径；真实衣柜在 m0 内则存相对路径。
    assert.match(item.images.front ?? '', /[\\/]images[\\/].+[\\/]front\.jpg$/);
    assert.ok(item.images['detail-2']);

    // 重新实例化应读到同一份 JSON（原子写已落盘）。
    const reloaded = new WardrobeStore(dir);
    assert.equal(reloaded.list().length, 1);
    assert.equal(reloaded.get(item.id)?.brand, 'Levi');
    assert.ok(existsSync(join(dir, 'items.json')));
    assert.ok(JSON.parse(readFileSync(join(dir, 'items.json'), 'utf8'))[0].id === item.id);

    assert.ok(reloaded.resolveImage(item.id, 'front'));
    assert.equal(reloaded.resolveImage(item.id, 'detail-9'), undefined);
    assert.equal(reloaded.resolveImage(item.id, '../items.json'), undefined);
    assert.equal(reloaded.resolveImage('missing', 'front'), undefined);

    assert.equal(reloaded.remove(item.id), true);
    assert.equal(reloaded.remove(item.id), false);
    assert.equal(existsSync(join(dir, 'images', item.id)), false);
    assert.deepEqual(new WardrobeStore(dir).list(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queryWardrobe filters, sorts newest-first, paginates and collects colors', () => {
  const make = (
    id: string,
    overrides: Partial<WardrobeItem> = {},
  ): WardrobeItem => {
    const base: WardrobeItem = {
      id,
      category: 'tops',
      subcategory: 'tshirt',
      brand: 'UNIQLO',
      model: '455359',
      color: '黑色',
      notes: '纯棉',
      images: { front: `users/1/wardrobe/images/${id}/front.jpg` },
      createdAt: '2026-01-01T00:00:00.000Z',
      variants: [],
    };
    const merged = { ...base, ...overrides };
    return {
      ...merged,
      variants: overrides.variants ?? [
        { id: 'main', ...(merged.color ? { color: merged.color } : {}), images: merged.images },
      ],
    };
  };

  const items: WardrobeItem[] = [
    make('wd-a', { createdAt: '2026-01-01T00:00:00.000Z' }),
    make('wd-b', { createdAt: '2026-01-02T00:00:00.000Z', color: '白色', subcategory: 'jeans', category: 'bottoms' }),
    make('wd-c', { createdAt: '2026-01-02T00:00:00.000Z', brand: 'Nike', color: '黑色' }),
    make('wd-d', { createdAt: '2026-01-03T00:00:00.000Z', subcategory: 'dress', category: 'dresses', color: '红色', brand: 'Zara', model: 'DRS-1' }),
  ];

  // 默认全部，最新在前（同 createdAt 按 id 倒序）。
  const all = queryWardrobe(items);
  assert.deepEqual(all.items.map((item) => item.id), ['wd-d', 'wd-c', 'wd-b', 'wd-a']);
  assert.equal(all.matched, 4);
  assert.equal(all.hasMore, false);
  assert.deepEqual(all.colors.sort(), ['白色', '红色', '黑色'].sort());

  // 大类过滤。
  assert.deepEqual(queryWardrobe(items, { category: 'bottoms' }).items.map((item) => item.id), ['wd-b']);
  assert.equal(queryWardrobe(items, { category: 'all' }).matched, 4);

  // 关键词命中品牌、颜色、细分名、展示名。
  assert.deepEqual(queryWardrobe(items, { q: 'nike' }).items.map((item) => item.id), ['wd-c']);
  assert.deepEqual(queryWardrobe(items, { q: '黑色' }).items.map((item) => item.id), ['wd-c', 'wd-a']);
  assert.deepEqual(queryWardrobe(items, { q: '连衣裙' }).items.map((item) => item.id), ['wd-d']);
  assert.deepEqual(queryWardrobe(items, { q: 'uniqlo 455359' }).items.map((item) => item.id), ['wd-b', 'wd-a']);

  // keyset 分页：limit 2 + before 游标不重不漏，matched 不受 limit 影响。
  const page1 = queryWardrobe(items, { limit: 2 });
  assert.deepEqual(page1.items.map((item) => item.id), ['wd-d', 'wd-c']);
  assert.equal(page1.matched, 4);
  assert.equal(page1.hasMore, true);
  const last = page1.items[page1.items.length - 1]!;
  const page2 = queryWardrobe(items, { limit: 2, before: { createdAt: last.createdAt, id: last.id } });
  assert.deepEqual(page2.items.map((item) => item.id), ['wd-b', 'wd-a']);
  assert.equal(page2.hasMore, false);
  const collected = [...page1.items, ...page2.items].map((item) => item.id);
  assert.equal(new Set(collected).size, 4);
});

test('temporary wardrobe entries expire exactly seven days after creation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-temporary-'));
  try {
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const now = () => new Date(nowMs);
    const store = new WardrobeStore(dir, undefined, now);
    const permanent = await store.add({ subcategory: 'jeans', brand: 'Levi' }, await imageFiles(0));
    const temporary = await store.add({ subcategory: 'tshirt', brand: 'UNIQLO' }, await imageFiles(0), 'temporary');

    assert.equal(permanent.expiresAt, undefined);
    assert.equal(temporary.createdAt, '2026-01-01T00:00:00.000Z');
    assert.equal(temporary.expiresAt, '2026-01-08T00:00:00.000Z');
    assert.deepEqual(store.list().map((item) => item.id), [permanent.id]);
    assert.deepEqual(store.list('temporary').map((item) => item.id), [temporary.id]);
    assert.deepEqual(store.counts(), { permanent: 1, temporary: 1 });

    const frontPath = store.resolveImage(temporary.id, 'front')!;
    const edited = await store.update(temporary.id, { subcategory: 'tshirt', brand: 'Edited' });
    assert.equal(edited?.expiresAt, temporary.expiresAt);

    // 到期前一毫秒仍可用，刚好到期即不可见；编辑和取图都不能续期。
    nowMs = Date.parse('2026-01-08T00:00:00.000Z') - 1;
    assert.ok(store.get(temporary.id));
    assert.equal(store.resolveImage(temporary.id, 'front'), frontPath);
    nowMs = Date.parse('2026-01-08T00:00:00.000Z');
    assert.equal(store.get(temporary.id), undefined);
    assert.equal(store.resolveImage(temporary.id, 'front'), undefined);
    assert.deepEqual(store.list('temporary'), []);
    assert.deepEqual(store.counts(), { permanent: 1, temporary: 0 });
    assert.equal(await store.update(temporary.id, { subcategory: 'tshirt' }), undefined);
    assert.equal(store.promote(temporary.id), undefined);
    assert.equal(store.remove(temporary.id), false);
    assert.ok(existsSync(frontPath));

    const pruned = store.pruneExpired();
    assert.deepEqual(pruned.deleted, [temporary.id]);
    assert.equal(existsSync(frontPath), false);
    assert.ok(existsSync(store.resolveImage(permanent.id, 'front')!));

    const reloaded = new WardrobeStore(dir, undefined, now);
    assert.deepEqual(reloaded.list().map((item) => item.id), [permanent.id]);
    assert.deepEqual(reloaded.list('temporary'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('promoting a temporary wardrobe item keeps it permanently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-promote-'));
  try {
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const store = new WardrobeStore(dir, undefined, () => new Date(nowMs));
    const temporary = await store.add({ subcategory: 'shirt', brand: 'UNIQLO' }, await imageFiles(1), 'temporary');
    const frontPath = store.resolveImage(temporary.id, 'front')!;
    const frontBytes = readFileSync(frontPath);

    const promoted = store.promote(temporary.id);
    assert.ok(promoted);
    assert.equal(promoted.id, temporary.id);
    assert.equal(promoted.createdAt, temporary.createdAt);
    assert.equal(promoted.updatedAt, temporary.updatedAt);
    assert.equal(promoted.expiresAt, undefined);
    assert.equal(store.resolveImage(temporary.id, 'front'), frontPath);
    assert.deepEqual(readFileSync(frontPath), frontBytes);
    assert.deepEqual(store.counts(), { permanent: 1, temporary: 0 });

    // 重复转长期不改变数据；即使已过原到期时间也仍是长期单品。
    const again = store.promote(temporary.id);
    assert.deepEqual(again, promoted);
    nowMs = Date.parse('2026-02-01T00:00:00.000Z');
    assert.deepEqual(store.list().map((item) => item.id), [temporary.id]);
    assert.deepEqual(new WardrobeStore(dir, undefined, () => new Date(nowMs)).list().map((item) => item.id), [temporary.id]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruning expires only overdue temporary items', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-prune-'));
  try {
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const store = new WardrobeStore(dir, undefined, () => new Date(nowMs));
    const expired = await store.add({ subcategory: 'tshirt', brand: 'Old' }, await imageFiles(0), 'temporary');
    nowMs = Date.parse('2026-01-09T00:00:00.000Z');
    const fresh = await store.add({ subcategory: 'tshirt', brand: 'New' }, await imageFiles(0), 'temporary');

    const pruned = store.pruneExpired();
    assert.deepEqual(pruned.deleted, [expired.id]);
    assert.equal(existsSync(join(dir, 'images', expired.id)), false);
    assert.ok(store.get(fresh.id));
    assert.ok(existsSync(join(dir, 'images', fresh.id)));

    // 没有到期项时重复清理无副作用。
    assert.deepEqual(store.pruneExpired(), { deleted: [] });
    assert.deepEqual(store.list('temporary').map((item) => item.id), [fresh.id]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruning while an update is processing images leaves no resurrected files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-update-race-'));
  try {
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const store = new WardrobeStore(dir, undefined, () => new Date(nowMs));
    const item = await store.add({ subcategory: 'tshirt', brand: 'Old' }, await imageFiles(0), 'temporary');
    const newFront = await jpeg('#ff0000');

    // 更新通过到期检查后立刻到期并清理，规范化图片期间条目已从内存和磁盘消失。
    nowMs = Date.parse('2026-01-07T23:59:59.999Z');
    const updating = store.update(item.id, { subcategory: 'tshirt', brand: 'New' }, { front: newFront });
    nowMs = Date.parse('2026-01-08T00:00:00.000Z');
    assert.deepEqual(store.pruneExpired(), { deleted: [item.id] });
    assert.equal(await updating, undefined);
    assert.equal(existsSync(join(dir, 'images', item.id)), false);
    assert.deepEqual(new WardrobeStore(dir, undefined, () => new Date(nowMs)).list('temporary'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queryWardrobe filters accessories by taxonomy group', () => {
  const make = (id: string, subcategory: string, category: WardrobeItem['category']): WardrobeItem => ({
    id,
    category,
    subcategory,
    images: { front: `users/1/wardrobe/images/${id}/front.jpg` },
    variants: [{ id: 'main', images: { front: `users/1/wardrobe/images/${id}/front.jpg` } }],
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const items: WardrobeItem[] = [
    make('wd-coat', 'outerwear', 'outwear'),
    make('wd-cap', 'cap', 'hats'),
    make('wd-necklace', 'necklace', 'necklaces'),
    make('wd-earrings', 'earrings', 'earrings'),
    make('wd-socks', 'socks', 'socks'),
    // 未知细分的旧条目按存储的 category 回落。
    make('wd-legacy', 'legacy-item', 'hats'),
  ];
  const ids = (category: string): string[] =>
    queryWardrobe(items, { category }).items.map((item) => item.id).sort();

  // 上装组包含外套（category 是 outwear）。
  assert.deepEqual(ids('tops'), ['wd-coat']);
  // 首饰组包含项链和耳环两个 category。
  assert.deepEqual(ids('jewelry'), ['wd-earrings', 'wd-necklace']);
  assert.deepEqual(ids('hats'), ['wd-cap', 'wd-legacy']);
  assert.deepEqual(ids('socks'), ['wd-socks']);
});

test('queryWardrobe filters by exact subcategory and combines with group and keyword', () => {
  const make = (
    id: string,
    subcategory: string,
    category: WardrobeItem['category'],
    overrides: Partial<WardrobeItem> = {},
  ): WardrobeItem => {
    const base: WardrobeItem = {
      id,
      category,
      subcategory,
      images: { front: `users/1/wardrobe/images/${id}/front.jpg` },
      variants: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const merged = { ...base, ...overrides };
    return {
      ...merged,
      variants: [{ id: 'main', ...(merged.color ? { color: merged.color } : {}), images: merged.images }],
    };
  };
  const items: WardrobeItem[] = [
    make('wd-tee', 'tshirt', 'tops', { brand: 'UNIQLO', color: '黑色', createdAt: '2026-01-01T00:00:00.000Z' }),
    make('wd-nike-tee', 'tshirt', 'tops', { brand: 'Nike', color: '白色', createdAt: '2026-01-02T00:00:00.000Z' }),
    make('wd-shirt', 'shirt', 'tops', { brand: 'Zara', createdAt: '2026-01-03T00:00:00.000Z' }),
    make('wd-sneakers', 'sneakers', 'shoes', { brand: 'Adidas', createdAt: '2026-01-04T00:00:00.000Z' }),
    make('wd-others', 'shoes', 'shoes', { brand: 'Clarks', createdAt: '2026-01-05T00:00:00.000Z' }),
    make('wd-legacy', 'legacy-shoe', 'shoes', { brand: 'Old', createdAt: '2026-01-06T00:00:00.000Z' }),
    make('wd-short-socks', 'socks', 'socks', { brand: 'Boss', createdAt: '2026-01-07T00:00:00.000Z' }),
    make('wd-stockings', 'stockings', 'socks', { brand: 'Sheer', createdAt: '2026-01-08T00:00:00.000Z' }),
  ];
  const ids = (query: Parameters<typeof queryWardrobe>[1]): string[] =>
    queryWardrobe(items, query).items.map((item) => item.id);

  // 单独按细分筛选，跨组只认精确细分。
  const tees = queryWardrobe(items, { subcategory: 'tshirt' });
  assert.deepEqual(tees.items.map((item) => item.id), ['wd-nike-tee', 'wd-tee']);
  assert.equal(tees.matched, 2);
  assert.equal(tees.total, items.length);
  assert.deepEqual([...tees.colors].sort(), ['白色', '黑色'].sort());

  // 大类 + 细分：AND 收窄。
  assert.deepEqual(ids({ category: 'tops' }), ['wd-shirt', 'wd-nike-tee', 'wd-tee']);
  assert.deepEqual(ids({ category: 'tops', subcategory: 'tshirt' }), ['wd-nike-tee', 'wd-tee']);
  assert.deepEqual(ids({ category: 'tops', subcategory: 'jeans' }), []);
  assert.equal(queryWardrobe(items, { category: 'tops', subcategory: 'jeans' }).matched, 0);

  // 重名 id：shoes / socks 作为细分只命中同名细分，作为大类命中整组。
  assert.deepEqual(ids({ category: 'shoes' }), ['wd-legacy', 'wd-others', 'wd-sneakers']);
  assert.deepEqual(ids({ subcategory: 'shoes' }), ['wd-others']);
  assert.deepEqual(ids({ category: 'shoes', subcategory: 'shoes' }), ['wd-others']);
  assert.deepEqual(ids({ category: 'socks' }), ['wd-stockings', 'wd-short-socks']);
  assert.deepEqual(ids({ subcategory: 'socks' }), ['wd-short-socks']);

  // 未知细分的旧条目不被具体细分命中。
  assert.deepEqual(ids({ subcategory: 'sneakers' }), ['wd-sneakers']);

  // 细分 + 关键词：AND。
  assert.deepEqual(ids({ subcategory: 'tshirt', q: 'nike' }), ['wd-nike-tee']);

  // 细分筛选下的 keyset 分页：游标、matched、hasMore 与未筛选一致。
  const page1 = queryWardrobe(items, { subcategory: 'tshirt', limit: 1 });
  assert.deepEqual(page1.items.map((item) => item.id), ['wd-nike-tee']);
  assert.equal(page1.matched, 2);
  assert.equal(page1.hasMore, true);
  const last = page1.items[page1.items.length - 1]!;
  const page2 = queryWardrobe(items, {
    subcategory: 'tshirt',
    limit: 1,
    before: { createdAt: last.createdAt, id: last.id },
  });
  assert.deepEqual(page2.items.map((item) => item.id), ['wd-tee']);
  assert.equal(page2.matched, 2);
  assert.equal(page2.hasMore, false);
});

test('wardrobe variants share style metadata and keep images independent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-variants-'));
  try {
    const store = new WardrobeStore(dir);
    const created = await store.add(
      { subcategory: 'tshirt', brand: 'UNIQLO', color: '黑色', pattern: '纯色', garmentAttributes: { fit: 'loose' } },
      { front: await jpeg('#111111') },
    );
    assert.equal(created.variants.length, 1);
    assert.equal(created.variants[0]!.id, 'main');
    const primaryFront = store.resolveImage(created.id, 'front')!;

    const withFloarl = await store.addVariant(
      created.id,
      { color: '白色', pattern: '碎花' },
      { front: await jpeg('#eeeeee'), details: [await jpeg('#ff00ff')] },
    );
    assert.ok(withFloarl);
    assert.equal(withFloarl.variants.length, 2);
    assert.equal(withFloarl.color, '黑色');
    assert.equal(withFloarl.variants[1]!.color, '白色');
    assert.match(withFloarl.variants[1]!.images.front ?? '', /[\\/]variants[\\/]wv-[a-z0-9]+[\\/]front\.jpg$/i);
    const variantId = withFloarl.variants[1]!.id;
    assert.notEqual(store.resolveImage(created.id, 'front', variantId), primaryFront);

    // 搜索和颜色候选覆盖全部变体，但条目本身仍只算一件。
    const hit = queryWardrobe([withFloarl], { q: '碎花' });
    assert.equal(hit.matched, 1);
    assert.deepEqual(hit.colors.sort(), ['白色', '黑色'].sort());

    const renamed = await store.updateVariant(created.id, variantId, { color: '米白', pattern: '小碎花' });
    assert.equal(renamed?.variants[1]!.color, '米白');
    assert.equal(renamed?.variants[1]!.pattern, '小碎花');
    assert.equal(renamed?.variants[1]!.frontShapeText, 'loose fit');

    // 删主配色后由剩下第一个接替主变体投影，不能留下空的顶层图片。
    const promoted = store.removeVariant(created.id, 'main');
    assert.ok(promoted);
    assert.equal(promoted.variants.length, 1);
    assert.equal(promoted.variants[0]!.id, variantId);
    assert.equal(promoted.color, '米白');
    assert.ok(store.resolveImage(created.id, 'front'));
    assert.equal(existsSync(primaryFront), false);
    assert.throws(() => store.removeVariant(created.id, variantId), /至少保留一个配色/);

    // 旧数据没有 variants 字段时合成唯一的 main 变体，并由顶层字段投影。
    const legacy = restoreWardrobeItem({
      id: 'wd-old',
      category: 'tops',
      subcategory: 'tshirt',
      color: '蓝色',
      images: { front: 'wardrobe/images/wd-old/front.jpg' },
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(legacy.variants[0]!.id, 'main');
    assert.equal(legacy.variants[0]!.color, '蓝色');
    assert.equal(legacy.images.front, 'wardrobe/images/wd-old/front.jpg');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('high-low hems and slits keep only valid dependent attributes', () => {
  const attrs = parseGarmentAttributes({
    hemShape: 'high-low',
    hemLandmark: 'upper-thigh',
    backHemLandmark: 'ankle',
    slit: 'both-sides',
    slitLandmark: 'upper-thigh',
  });
  assert.deepEqual(attrs, {
    hemShape: 'high-low',
    hemLandmark: 'upper-thigh',
    backHemLandmark: 'ankle',
    slit: 'both-sides',
    slitLandmark: 'upper-thigh',
  });

  // 不是前短后长时保留后摆位置没有意义；没有开衩时也不保留开衩上端。
  const cleaned = parseGarmentAttributes({
    hemShape: 'even',
    hemLandmark: 'knee',
    backHemLandmark: 'ankle',
    slit: 'none',
    slitLandmark: 'knee',
  });
  assert.deepEqual(cleaned, { hemShape: 'even', hemLandmark: 'knee', slit: 'none' });
});

test('skirt structure fields apply to dresses and bottoms but not tops', () => {
  const dressFields = applicableGarmentAttributeFields('dresses');
  const bottomFields = applicableGarmentAttributeFields('bottoms');
  for (const field of ['hemShape', 'backHemLandmark', 'slit', 'slitLandmark']) {
    assert.ok(dressFields.includes(field as never), `dresses should include ${field}`);
    assert.ok(bottomFields.includes(field as never), `bottoms should include ${field}`);
    assert.ok(!applicableGarmentAttributeFields('tops').includes(field as never), `tops should not include ${field}`);
  }
});

test('high-low and slit attributes produce generation instructions that forbid collapsing them', () => {
  const attrs = {
    hemShape: 'high-low' as const,
    hemLandmark: 'upper-thigh' as const,
    backHemLandmark: 'ankle' as const,
    slit: 'both-sides' as const,
    slitLandmark: 'upper-thigh' as const,
  };
  const phrase = describeGarmentAttributesEn(attrs);
  assert.match(phrase, /high-low hem/i);
  assert.match(phrase, /back hem reaches the ankle/i);
  assert.match(phrase, /slits on both sides/i);

  const instructions = describeGarmentShapeInstructionsEn(attrs).join(' ');
  assert.match(instructions, /front hem must end exactly at the upper thigh/i);
  assert.match(instructions, /back panel.*ankle/i);
  assert.match(instructions, /do not shorten the back/i);
  assert.match(instructions, /do not close|do not sew/i);
});

test('skirt styles and shoe constructions exist as selectable subcategories', () => {
  for (const [id, category] of [
    ['qipao-dress', 'dresses'],
    ['high-low-dress', 'dresses'],
    ['slip-dress', 'dresses'],
    ['shirt-dress', 'dresses'],
    ['pinafore-dress', 'dresses'],
    ['high-low-skirt', 'bottoms'],
    ['a-line-skirt', 'bottoms'],
    ['pencil-skirt', 'bottoms'],
    ['pleated-skirt', 'bottoms'],
    ['wrap-skirt', 'bottoms'],
    ['pumps', 'shoes'],
    ['flats', 'shoes'],
    ['loafers', 'shoes'],
    ['mary-janes', 'shoes'],
  ] as const) {
    assert.equal(findSubcategory(id)?.category, category, `missing subcategory ${id}`);
  }
  const pumps = describeGarmentDetail('pumps', '黑色', { heelHeight: 'high' });
  assert.match(pumps, /a pair of pumps/);
  assert.match(pumps, /high heel/);
  assert.match(describeGarmentDetail('mary-janes', '黑色'), /a pair of Mary Jane shoes/);
});

test('remaining garment and accessory groups expose specific subcategories', () => {
  for (const [id, group, category] of [
    ['tank-top', 'tops', 'tops'],
    ['polo', 'tops', 'tops'],
    ['cardigan', 'tops', 'outwear'],
    ['vest', 'tops', 'outwear'],
    ['blazer', 'tops', 'outwear'],
    ['trench-coat', 'tops', 'outwear'],
    ['coat', 'tops', 'outwear'],
    ['down-jacket', 'tops', 'outwear'],
    ['leather-jacket', 'tops', 'outwear'],
    ['wide-leg-pants', 'bottoms', 'bottoms'],
    ['straight-pants', 'bottoms', 'bottoms'],
    ['cargo-pants', 'bottoms', 'bottoms'],
    ['sweatpants', 'bottoms', 'bottoms'],
    ['leggings', 'bottoms', 'bottoms'],
    ['shorts', 'bottoms', 'bottoms'],
    ['beret', 'hats', 'hats'],
    ['fedora', 'hats', 'hats'],
    ['bucket-bag', 'bags', 'bags'],
    ['clutch', 'bags', 'bags'],
    ['messenger-bag', 'bags', 'bags'],
    ['belt-bag', 'bags', 'bags'],
    ['silk-scarf', 'scarves', 'scarves'],
    ['bandana', 'scarves', 'scarves'],
    ['bow-tie', 'ties', 'ties'],
    ['ascot', 'ties', 'ties'],
    ['goggles', 'glasses', 'glasses'],
    ['no-show-socks', 'socks', 'socks'],
    ['over-knee-socks', 'socks', 'socks'],
    ['slouch-socks', 'socks', 'socks'],
    ['fishnet-stockings', 'socks', 'socks'],
    ['bracelet', 'jewelry', 'bracelets'],
    ['ring', 'jewelry', 'rings'],
    ['brooch', 'jewelry', 'brooches'],
    ['hairband', 'hair-accessories', 'hair-accessories'],
    ['hair-clip', 'hair-accessories', 'hair-accessories'],
    ['hair-tie', 'hair-accessories', 'hair-accessories'],
    ['wig', 'wigs', 'wigs'],
  ] as const) {
    assert.equal(findSubcategory(id)?.category, category, `missing subcategory ${id}`);
    assert.equal(findGroupOfSubcategory(id)?.id, group, `wrong group for ${id}`);
  }
  assert.equal(findGroupOfSubcategory('outerwear')?.id, 'tops');
  assert.equal(findGroupOfSubcategory('cardigan')?.accessory, undefined);
  assert.equal(findGroupOfSubcategory('hairband')?.accessory, true);
  assert.ok(['bracelets', 'rings', 'brooches', 'hair-accessories', 'wigs'].every((category) =>
    isAccessoryCategory(category as never),
  ));
  assert.ok(['bracelets', 'rings', 'brooches', 'hair-accessories', 'wigs'].every((category) =>
    isDressCompanionCategory(category as never),
  ));
  assert.ok(['bracelets', 'rings', 'brooches', 'hair-accessories'].every((category) =>
    !isCostumeCompanionCategory(category as never),
  ));

  for (const [id, noun] of [
    ['wide-leg-pants', 'wide-leg trousers'],
    ['straight-pants', 'straight trousers'],
    ['cargo-pants', 'cargo trousers'],
    ['sweatpants', 'sweatpants'],
    ['leggings', 'leggings'],
    ['shorts', 'shorts'],
    ['no-show-socks', 'no-show socks'],
    ['over-knee-socks', 'over-knee socks'],
    ['fishnet-stockings', 'fishnet stockings'],
  ] as const) {
    assert.equal(describeGarmentDetail(id), `a pair of ${noun}`);
  }
  assert.match(describeGarmentDetail('bracelet', '金色'), /a bracelet/);
  assert.match(describeGarmentDetail('hairband', '黑色'), /a headband/);
});

test('new sock subcategories get layering defaults', () => {
  assert.equal(defaultSockLengthOf('no-show-socks'), 'no-show');
  assert.equal(defaultSockLengthOf('over-knee-socks'), 'over-knee');
  assert.equal(defaultSockLengthOf('slouch-socks'), 'mid-calf');
  assert.equal(defaultSockLengthOf('fishnet-stockings'), 'over-knee');
  assert.equal(sockLayerRankOf('no-show-socks'), 0);
  assert.equal(sockLayerRankOf('over-knee-socks'), 4);
  assert.ok(sockLayerRankOf('no-show-socks') < sockLayerRankOf('slouch-socks'));
});

test('female-only subcategories are excluded for male models only', () => {
  const femaleOnly = [
    'hairband',
    'hair-clip',
    'hair-tie',
    'dress',
    'qipao-dress',
    'high-low-dress',
    'slip-dress',
    'shirt-dress',
    'pinafore-dress',
    'skirt',
    'high-low-skirt',
    'a-line-skirt',
    'pencil-skirt',
    'pleated-skirt',
    'wrap-skirt',
    'pumps',
    'flats',
    'mary-janes',
    'heels',
    'knee-high-socks',
    'over-knee-socks',
    'stockings',
    'fishnet-stockings',
    'tights',
  ];
  for (const id of femaleOnly) {
    assert.equal(isSubcategoryFemaleOnly(id), true, id);
    assert.equal(isSubcategorySuitableForGender(id, 'male'), false, id);
    assert.equal(isSubcategorySuitableForGender(id, 'female'), true, id);
    assert.equal(isSubcategorySuitableForGender(id), true, id);
  }
  const unisex = [
    'tshirt',
    'shirt',
    'coat',
    'jeans',
    'shorts',
    'leggings',
    'sneakers',
    'boots',
    'sandals',
    'loafers',
    'socks',
    'crew-socks',
    'slouch-socks',
    'cap',
    'handbag',
    'eyeglasses',
    'tie',
    'necklace',
    'ring',
    'wig',
    'costume',
  ];
  for (const id of unisex) {
    assert.equal(isSubcategoryFemaleOnly(id), false, id);
    assert.equal(isSubcategorySuitableForGender(id, 'male'), true, id);
  }
  // 未知细分保守放行。
  assert.equal(isSubcategoryFemaleOnly('unknown-item'), false);
  assert.equal(isSubcategorySuitableForGender('unknown-item', 'male'), true);
});

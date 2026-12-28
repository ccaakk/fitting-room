import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStageCase,
  continuationContext,
  hasRelayBlueprint,
  planRelayStages,
} from '../src/providers/relay-stages.ts';
import type { Category, TestCase } from '../src/types.ts';

function garment(category: Category, blueprint = false) {
  return {
    asset: { url: `https://example.com/${category}.jpg` },
    categories: [category] as Category[],
    ...(blueprint ? { garmentAttributes: { fit: 'regular' as const } } : {}),
  };
}

function makeCase(categories: Array<{ category: Category; blueprint?: boolean }>, identity = true): TestCase {
  return {
    id: 'stage-test',
    provider: 'relay',
    mode: 'outfit',
    person: { url: 'https://example.com/person.jpg' },
    ...(identity ? { identityReference: { url: 'https://example.com/identity.jpg' } } : {}),
    garmentImages: categories.map((entry) => garment(entry.category, entry.blueprint)),
    options: { relayAspectRatio: '2:3', relayResolution: '2K', preservePrompt: 'keep me' },
  };
}

test('hasRelayBlueprint is true for shoes with shoe attributes and false otherwise', () => {
  const highHeels = {
    asset: { url: 'https://example.com/heels.jpg' },
    categories: ['shoes'] as Category[],
    garmentAttributes: { heelHeight: 'high' as const },
  };
  const boots = {
    asset: { url: 'https://example.com/boots.jpg' },
    categories: ['shoes'] as Category[],
    garmentAttributes: { bootShaftHeight: 'knee' as const },
  };
  assert.equal(hasRelayBlueprint(highHeels), true);
  assert.equal(hasRelayBlueprint(boots), true);
  assert.equal(hasRelayBlueprint(garment('shoes')), false);
  assert.equal(hasRelayBlueprint({ ...garment('shoes'), garmentAttributes: { fit: 'loose' as const } }), false);
  assert.equal(hasRelayBlueprint(garment('socks')), false);
  // 假发没有版型蓝图。
  assert.equal(
    hasRelayBlueprint({ ...garment('wigs'), garmentAttributes: { fit: 'loose', hemLandmark: 'knee' } }),
    false,
  );
  // 整套造型是一整身 look：即使旧数据带单件版型属性也不出蓝图。
  assert.equal(
    hasRelayBlueprint({
      ...garment('costume'),
      garmentAttributes: { fit: 'loose', silhouette: 'a-line', hemLandmark: 'knee', sleeveLength: 'long' },
    }),
    false,
  );
});

test('unanchored fit overrides suppress the blueprint and keep stage image counts aligned', () => {
  const override = {
    ...garment('tops', true),
    fitAdjustmentOverrides: { fit: 1 as const },
  };
  assert.equal(hasRelayBlueprint(override), false);
  const testCase: TestCase = {
    ...makeCase([{ category: 'tops', blueprint: true }], false),
    garmentImages: [override],
  };
  const chain = planRelayStages(testCase);
  assert.equal(chain.blueprintCount, 0);
  assert.equal(chain.stages[0]?.blueprintIndexes.length, 0);
  assert.equal(chain.stages[0]?.imageCount, 2);
});

test('relay stage planner keeps one stage when the full reference set fits in 16 images', () => {
  const testCase = makeCase([
    ...Array.from({ length: 5 }, () => ({ category: 'tops' as const, blueprint: true })),
    ...Array.from({ length: 4 }, () => ({ category: 'bottoms' as const })),
  ]);
  const chain = planRelayStages(testCase);

  assert.equal(chain.split, false);
  assert.equal(chain.stages.length, 1);
  assert.equal(chain.totalImageCount, 16);
  assert.deepEqual(chain.stages[0]!.garmentIndexes, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(chain.stages[0]!.blueprintIndexes.length, 5);
  assert.equal(chain.stages[0]!.imageCount, 16);
  assert.equal(chain.stages[0]!.base, 'original-person');
});

test('relay stage planner splits only when the full reference set exceeds 16 images', () => {
  const testCase = makeCase([
    ...Array.from({ length: 6 }, () => ({ category: 'tops' as const, blueprint: true })),
    ...Array.from({ length: 3 }, () => ({ category: 'bottoms' as const })),
  ]);
  const chain = planRelayStages(testCase);

  assert.equal(chain.split, true);
  assert.equal(chain.totalImageCount, 17);
  assert.equal(chain.stages.length, 2);
  assert.deepEqual(chain.stages.map((stage) => stage.base), ['original-person', 'previous-result']);

  const garments = chain.stages.flatMap((stage) => stage.garmentIndexes);
  assert.equal(garments.length, 9);
  assert.deepEqual([...garments].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(chain.stages.reduce((sum, stage) => sum + stage.blueprintIndexes.length, 0), 6);

  for (const stage of chain.stages) {
    assert.ok(stage.garmentIndexes.length <= 9);
    assert.ok(stage.imageCount <= 16);
    for (const localIndex of stage.blueprintIndexes) {
      assert.ok(localIndex >= 0 && localIndex < stage.garmentIndexes.length);
      const originalIndex = stage.garmentIndexes[localIndex]!;
      assert.equal(hasRelayBlueprint(testCase.garmentImages[originalIndex]!), true);
    }
  }
});

test('relay stage planner keeps socks before shoes and clothing before accessories', () => {
  const testCase = makeCase([
    { category: 'shoes' },
    { category: 'socks' },
    { category: 'tops', blueprint: true },
    { category: 'bottoms', blueprint: true },
    { category: 'hats' },
    { category: 'tops', blueprint: true },
    { category: 'tops', blueprint: true },
    { category: 'tops', blueprint: true },
    { category: 'tops', blueprint: true },
  ]);
  const chain = planRelayStages(testCase);
  assert.equal(chain.split, true);

  const appliedOrder = chain.stages.flatMap((stage) => stage.garmentIndexes);
  const orderOf = (originalIndex: number): number => appliedOrder.indexOf(originalIndex);

  assert.ok(orderOf(1) < orderOf(0), 'socks must be applied before shoes');
  assert.ok(orderOf(4) > orderOf(2), 'accessories must follow clothing');
  assert.ok(orderOf(4) > orderOf(8), 'accessories must follow later clothing');

  const topOrder = [2, 5, 6, 7, 8].map(orderOf);
  assert.deepEqual(topOrder, [...topOrder].sort((a, b) => a - b));
});

test('relay stage planner puts a wig in a later accessory stage, including alongside a costume', () => {
  const testCase = makeCase([
    ...Array.from({ length: 6 }, () => ({ category: 'tops' as const, blueprint: true })),
    { category: 'costume' },
    { category: 'bottoms' },
    { category: 'wigs' },
  ]);
  const chain = planRelayStages(testCase);
  assert.equal(chain.split, true);
  assert.equal(chain.stages.length, 2);
  // 整套造型（index 6）和衣服同步，假发（index 8）作为配饰落在下一步。
  assert.ok(chain.stages[0]!.garmentIndexes.includes(6));
  assert.deepEqual(chain.stages[1]!.garmentIndexes, [8]);
  const stageCase = buildStageCase(testCase, chain.stages[1]!);
  assert.deepEqual(stageCase.garmentImages.map((item) => item.categories), [['wigs']]);
});

test('buildStageCase keeps identity, options and only the stage garments', () => {
  const testCase = makeCase([
    { category: 'tops', blueprint: true },
    { category: 'bottoms', blueprint: true },
  ]);
  const chain = planRelayStages(testCase);
  const stage = { ...chain.stages[0]!, garmentIndexes: [1], blueprintIndexes: [0], imageCount: 4 };
  const stageCase = buildStageCase(testCase, stage);

  assert.equal(stageCase.person, testCase.person);
  assert.equal(stageCase.identityReference, testCase.identityReference);
  assert.deepEqual(stageCase.options, testCase.options);
  assert.equal(stageCase.garmentImages.length, 1);
  assert.equal(stageCase.garmentImages[0], testCase.garmentImages[1]);
  assert.equal(stageCase.mode, 'single');

  // 身份参考图裁成头肩照的标记要一路带到每一步，否则只有第一步锁五官、后续步骤又会拿原图姿势。
  const headshotCase: TestCase = { ...testCase, options: { ...testCase.options, identityHeadshot: true } };
  const headshotStage = buildStageCase(headshotCase, stage);
  assert.equal(headshotStage.options?.identityHeadshot, true);
  assert.equal(headshotCase.options?.identityHeadshot, true);
});

test('buildStageCase carries the whole-selection socks-without-shoes decision into every stage', () => {
  const socksCase = makeCase([{ category: 'socks' }]);
  const socksChain = planRelayStages(socksCase);
  const socksStage = buildStageCase(socksCase, socksChain.stages[0]!);
  assert.equal(socksStage.options?.socksWithoutShoes, true);
  // 不修改完整用例本身的 options。
  assert.equal(socksCase.options?.socksWithoutShoes, undefined);

  // 整单同时选了袜子 + 鞋：只含袜子的那一步看不到鞋，也不能当成「没选鞋」脱鞋。
  const socksAndShoes = makeCase([{ category: 'socks' }, { category: 'shoes' }]);
  const chain = planRelayStages(socksAndShoes);
  const socksOnlyStage = buildStageCase(socksAndShoes, {
    ...chain.stages[0]!,
    garmentIndexes: [0],
    blueprintIndexes: [],
    imageCount: 3,
  });
  assert.equal(socksOnlyStage.options?.socksWithoutShoes, false);
  assert.equal(socksOnlyStage.options?.preservePrompt, 'keep me');
});

test('continuationContext describes what previous stages already put on the person', () => {
  const testCase = makeCase([
    { category: 'shoes' },
    { category: 'socks' },
    { category: 'tops', blueprint: true },
    { category: 'bottoms', blueprint: true },
    { category: 'hats' },
    { category: 'tops', blueprint: true },
    { category: 'tops', blueprint: true },
    { category: 'tops', blueprint: true },
    { category: 'tops', blueprint: true },
  ]);
  const chain = planRelayStages(testCase);
  assert.equal(chain.split, true);
  const context = continuationContext(testCase, chain, chain.stages.length - 1);

  const priorIndexes = chain.stages.slice(0, -1).flatMap((stage) => stage.garmentIndexes);
  assert.equal(context.priorGarmentCount, priorIndexes.length);
  assert.equal(context.priorUpperCount, priorIndexes.filter((index) => testCase.garmentImages[index]!.categories.some((category) => category === 'tops' || category === 'outwear')).length);
  assert.equal(context.priorLegwearCount, priorIndexes.filter((index) => testCase.garmentImages[index]!.categories.includes('socks')).length);
  assert.equal(context.priorShoeCount, priorIndexes.filter((index) => testCase.garmentImages[index]!.categories.includes('shoes')).length);
});

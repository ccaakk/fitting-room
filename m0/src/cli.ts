import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCases, loadAssets, findCase, loadAssetBytes } from './assets.ts';
import { credentialPresence, loadConfig, relayEstimateCostCny, ROOT } from './config.ts';
import { reservedSpendCny } from './ledger.ts';
import { BUILTIN_MODEL_DEFS } from './models.ts';
import { findPosePreset, POSE_PRESETS } from './model-presets.ts';
import { planCase, printPlanDetails, type CasePlan } from './plan.ts';
import { runPoseGeneration } from './pose-gen.ts';
import { writeReport } from './report.ts';
import { checkRunPrerequisites, RunBlockedError, runCaseChecked } from './run-service.ts';
import { caseHasLocalAssets, caseNeedsOss } from './runner.ts';
import {
  GENERATED_DIR,
  generateSampleCandidate,
  planSampleUnit,
  promoteSampleCandidate,
} from './sample-gen.ts';
import { SAMPLE_UNITS, findSampleUnit } from './sample-prompts.ts';
import { applyRelaySettings, RelaySettingsStore, SETTINGS_FILE } from './settings.ts';
import type { AppConfig } from './config.ts';
import type { AssetMap, TestCase } from './types.ts';

const HELP = `M0 云端试衣验证工具

用法：
  npm run m0 -- doctor                 检查配置、凭证是否存在、样图是否齐全（不发起云端调用）
  npm run m0 -- list                   列出全部用例
  npm run m0 -- plan [caseId ...]      干跑：校验用例并估算费用
  npm run m0 -- run <caseId ...>       默认干跑；加 --execute 才发起真实调用
  npm run m0 -- gen-samples [unitId ...] [--model <name>] [--execute] [--force]
                                       通过外部中转生成样图候选；默认干跑，已有候选自动跳过
  npm run m0 -- promote-sample <unitId> <candidateIndex>
                                       把检查通过的候选复制到正式样图路径并记录选择
  npm run m0 -- gen-poses --model <female|male> [presetId ...] [--execute]
                                       给内置模特生成备用姿势候选；默认干跑，需人工筛选后登记
  npm run m0 -- report                 汇总 runs/ 下的记录，生成 runs/report.md

示例：
  npm run m0 -- plan
  npm run m0 -- gen-samples
  npm run m0 -- gen-samples top-tee --execute
  npm run m0 -- gen-samples --model gpt-image-1 --execute
  npm run m0 -- promote-sample top-tee 1
  npm run m0 -- run bailian-single-top --execute
`;

function selectPlans(cases: TestCase[], ids: string[], assets: AssetMap, config: AppConfig): CasePlan[] {
  const unique = [...new Set(ids)];
  const selected = unique.length > 0 ? unique.map((id) => findCase(cases, id)) : cases;
  return selected.map((testCase) => planCase(testCase, assets, config));
}

function printReadiness(plans: CasePlan[]): void {
  for (const plan of plans) printPlanDetails(plan);
}

function ensureReady(plans: CasePlan[]): void {
  const notReady = plans.filter((plan) => plan.errors.length > 0);
  if (notReady.length > 0) {
    throw new Error(`有 ${notReady.length} 个用例未就绪，请先处理上面列出的问题`);
  }
}

function commandDoctor(config: AppConfig, assets: AssetMap, cases: TestCase[]): number {
  console.log(`M0 目录：${ROOT}`);
  console.log('凭证（只显示是否已配置）：');
  for (const [name, value] of Object.entries(credentialPresence(config))) {
    console.log(`  ${name}: ${value === false ? '未配置' : value === true ? '已配置' : String(value)}`);
  }

  if (cases.length === 0) {
    console.log('cases/ 中没有用例');
    return 1;
  }

  const plans = selectPlans(cases, [], assets, config);
  const ready = plans.filter((plan) => plan.errors.length === 0).length;
  console.log(`用例：${cases.length} 个，就绪 ${ready} 个，未就绪 ${cases.length - ready} 个`);
  for (const plan of plans) printPlanDetails(plan);

  const bailianLocalCases = plans.filter(
    (plan) => plan.testCase.provider === 'bailian' && caseHasLocalAssets(plan.testCase, assets),
  ).length;
  const aidgeLocalCases = plans.filter((plan) => caseNeedsOss(plan.testCase, assets)).length;
  const relayCases = plans.filter((plan) => plan.testCase.provider === 'relay').length;
  if (relayCases > 0) {
    const keyState = config.relay.apiKey ? '已配置' : '未配置';
    const baseState = config.relay.baseUrl ? '已配置' : '未配置';
    console.log(`中转试衣：${relayCases} 个用例，模型 ${config.relay.model}（${config.relay.version}），地址 ${baseState}，Key ${keyState}，本地图片直接内联，不需要 OSS 或百炼 Key`);
  }
  if (bailianLocalCases > 0) {
    if (config.dashscopeApiKey) {
      console.log(`百炼本地样图：${bailianLocalCases} 个用例，将通过百炼临时存储上传（无需 OSS，48 小时自动清理）`);
    } else {
      console.log(`提示：${bailianLocalCases} 个百炼用例使用本地样图，需要 DASHSCOPE_API_KEY 才能临时上传（无需 OSS）`);
    }
  }
  if (aidgeLocalCases > 0) {
    if (config.oss) {
      console.log(`Aidge 本地样图：${aidgeLocalCases} 个用例，将上传 OSS 并生成短时签名 URL`);
    } else {
      console.log(`提示：${aidgeLocalCases} 个 Aidge 用例使用本地样图，需要配置 OSS_* 或改用公网 url；不影响百炼用例`);
    }
  }
  if (ready < cases.length) {
    console.log('提示：没有样图时先运行 npm run m0 -- gen-samples 生成候选，再用 promote-sample 入库');
  }
  return ready === cases.length ? 0 : 1;
}

function commandPlan(config: AppConfig, assets: AssetMap, cases: TestCase[], ids: string[]): number {
  if (cases.length === 0) {
    console.log('cases/ 中没有用例');
    return 1;
  }
  const plans = selectPlans(cases, ids, assets, config);
  printReadiness(plans);
  const total = plans.reduce((sum, plan) => sum + (plan.errors.length === 0 ? plan.estimatedCostCny : 0), 0);
  console.log(`合计预估：¥${total.toFixed(2)}（只统计就绪用例）`);
  return plans.every((plan) => plan.errors.length === 0) ? 0 : 1;
}

function commandList(cases: TestCase[]): number {
  if (cases.length === 0) {
    console.log('cases/ 中没有用例');
    return 1;
  }
  for (const testCase of cases) {
    console.log(`${testCase.id} | ${testCase.provider} | ${testCase.mode}${testCase.notes ? ` | ${testCase.notes}` : ''}`);
  }
  return 0;
}

async function commandRun(config: AppConfig, assets: AssetMap, cases: TestCase[], args: string[]): Promise<number> {
  const unknownFlags = args.filter((arg) => arg.startsWith('--') && arg !== '--execute');
  if (unknownFlags.length > 0) throw new Error(`未知参数：${unknownFlags.join(' ')}`);
  const execute = args.includes('--execute');
  const ids = args.filter((arg) => !arg.startsWith('--'));
  if (ids.length === 0) throw new Error('请指定至少一个用例 id；可用 npm run m0 -- list 查看');

  const plans = selectPlans(cases, ids, assets, config);
  printReadiness(plans);
  ensureReady(plans);

  const total = plans.reduce((sum, plan) => sum + plan.estimatedCostCny, 0);
  const reserved = reservedSpendCny();
  console.log(`本次预估：¥${total.toFixed(2)}；账本累计已预留：¥${reserved.toFixed(2)}`);

  if (!execute) {
    console.log('当前是 dry-run，没有调用云端。确认费用后加 --execute 才会真实调用。');
    return 0;
  }

  // 凭证检查与网页端共用，避免两套逻辑。
  try {
    checkRunPrerequisites(plans, config, assets);
  } catch (error) {
    if (error instanceof RunBlockedError) throw new Error(error.message);
    throw error;
  }

  let failures = 0;
  for (const plan of plans) {
    console.log(`\n开始执行：${plan.testCase.id}`);
    const record = await runCaseChecked(plan, config, assets);
    if (record.status === 'succeeded') {
      console.log(`成功：${record.runId} | ${(record.durationMs / 1000).toFixed(1)}s | 结果 ${record.resultFile ?? '未保存'}`);
    } else {
      failures += 1;
      console.log(`失败：${record.runId} | ${(record.durationMs / 1000).toFixed(1)}s | ${record.error ?? '未知错误'}`);
    }
  }

  const reportPath = writeReport();
  console.log(`\n记录已汇总：${reportPath}`);
  return failures === 0 ? 0 : 1;
}

function parseGenSamplesArgs(args: string[]): {
  ids: string[];
  execute: boolean;
  force: boolean;
  model?: string;
} {
  const ids: string[] = [];
  let execute = false;
  let force = false;
  let model: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--execute') {
      execute = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--model') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) throw new Error('--model 后面需要填写模型名');
      model = value;
      index += 1;
    } else if (arg.startsWith('--model=')) {
      const value = arg.slice('--model='.length);
      if (!value) throw new Error('--model 后面需要填写模型名');
      model = value;
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数：${arg}`);
    } else {
      ids.push(arg);
    }
  }
  return { ids, execute, force, model };
}

async function commandGenSamples(config: AppConfig, args: string[]): Promise<number> {
  const parsed = parseGenSamplesArgs(args);
  const uniqueIds = [...new Set(parsed.ids)];
  const units = uniqueIds.length > 0 ? uniqueIds.map((id) => findSampleUnit(SAMPLE_UNITS, id)) : SAMPLE_UNITS;
  const model = parsed.model ?? config.sampleModel;
  if (!model) throw new Error('没有可用的生图模型名，请设置 SAMPLE_GEN_MODEL 或传 --model');

  const plans = units.map((unit) => planSampleUnit(unit, parsed.force));
  console.log(`生图模型：${model}`);
  for (const plan of plans) {
    console.log(
      `${plan.unit.id} | 已有 ${plan.existingIndices.length} 张 | 将生成 ${plan.candidateIndices.length} 张 | ${plan.unit.size} | 输出 ${plan.unit.outputFile}`,
    );
    for (const check of plan.unit.checks) console.log(`  检查：${check}`);
  }

  const totalImages = plans.reduce((sum, plan) => sum + plan.candidateIndices.length, 0);
  if (totalImages === 0) {
    console.log('候选数量已满足，没有需要生成的图片。需要重生成请加 --force。');
    return 0;
  }

  if (config.sampleUnitCostCny === undefined) {
    console.log(`将生成 ${totalImages} 张；SAMPLE_UNIT_COST_CNY 未设置，无法估算费用，也不能真实调用。`);
  } else {
    console.log(
      `将生成 ${totalImages} 张；单价 ¥${config.sampleUnitCostCny.toFixed(2)}/张；预估 ¥${(totalImages * config.sampleUnitCostCny).toFixed(2)}`,
    );
  }

  if (!parsed.execute) {
    console.log('当前是 dry-run，没有调用云端。确认模型和费用后加 --execute 才会真实生成。');
    return 0;
  }

  if (!config.sampleApiBaseUrl || !config.sampleApiKey) {
    throw new Error('真实生成前需要在 .env 设置 SAMPLE_API_BASE_URL 和 SAMPLE_API_KEY');
  }
  if (config.sampleUnitCostCny === undefined) {
    throw new Error('真实生成前需要在 .env 设置 SAMPLE_UNIT_COST_CNY（按你的中转账单）');
  }

  const unitCost = config.sampleUnitCostCny;
  const totalCost = totalImages * unitCost;
  const reserved = reservedSpendCny();
  console.log(`本次预估：¥${totalCost.toFixed(2)}；账本累计已预留：¥${reserved.toFixed(2)}（只记录，不设上限）`);

  let failures = 0;
  let stopped = false;
  outer: for (const plan of plans) {
    for (const candidateIndex of plan.candidateIndices) {
      console.log(`\n生成 ${plan.unit.id} candidate-${candidateIndex}（${plan.unit.size}）...`);
      const record = await generateSampleCandidate(plan.unit, candidateIndex, config, model, unitCost);
      if (record.status === 'succeeded') {
        console.log(`成功：${record.sourceFile} | ${(record.durationMs / 1000).toFixed(1)}s`);
        continue;
      }
      failures += 1;
      console.log(`失败：${record.error ?? '未知错误'}`);
      if (/HTTP (400|401|403|404)\b/.test(record.error ?? '')) {
        console.log('鉴权或请求格式错误，停止后续生成，避免重复失败。');
        stopped = true;
        break outer;
      }
    }
  }

  console.log(`\n候选目录：${GENERATED_DIR}`);
  console.log('检查候选图后运行：npm run m0 -- promote-sample <unitId> <candidateIndex>');
  if (stopped) console.log('本次已提前停止，修正配置后重新运行即可；已有候选会自动跳过。');
  return failures === 0 ? 0 : 1;
}

function commandPromoteSample(args: string[]): number {
  const [unitId, indexRaw] = args;
  if (!unitId || !indexRaw) {
    throw new Error('用法：npm run m0 -- promote-sample <unitId> <candidateIndex>');
  }
  const candidateIndex = Number(indexRaw);
  if (!Number.isInteger(candidateIndex) || candidateIndex <= 0) {
    throw new Error('candidateIndex 必须是大于 0 的整数');
  }
  const result = promoteSampleCandidate(unitId, candidateIndex);
  console.log(`已采用：${result.sourceFile} -> ${result.outputFile}`);
  console.log('选择记录已更新：fixtures/_generated/selection.json');
  return 0;
}

function resolveBuiltinModel(value: string): string {
  if (value === 'female') return 'modelFemale';
  if (value === 'male') return 'modelMale';
  if (BUILTIN_MODEL_DEFS.some((def) => def.id === value)) return value;
  throw new Error('--model 只支持 female、male、modelFemale 或 modelMale');
}

function nextCandidateIndex(dir: string, presetId: string): number {
  if (!existsSync(dir)) return 1;
  const used = readdirSync(dir)
    .map((name) => new RegExp(`^${presetId}-(\\d+)\\.jpg$`).exec(name))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map((match) => Number(match[1]));
  return used.length === 0 ? 1 : Math.max(...used) + 1;
}

async function commandGenPoses(config: AppConfig, assets: AssetMap, args: string[]): Promise<number> {
  let modelArg: string | undefined;
  let execute = false;
  const ids: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--execute') execute = true;
    else if (arg === '--model') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) throw new Error('--model 后面需要填写 female 或 male');
      modelArg = value;
      index += 1;
    } else if (arg.startsWith('--model=')) {
      modelArg = arg.slice('--model='.length) || undefined;
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数：${arg}`);
    } else {
      ids.push(arg);
    }
  }
  if (!modelArg) throw new Error('请用 --model female 或 --model male 指定内置模特');

  const modelId = resolveBuiltinModel(modelArg);
  const definition = BUILTIN_MODEL_DEFS.find((def) => def.id === modelId)!;
  const sourceAsset = assets[modelId];
  if (!sourceAsset?.file) throw new Error(`assets.json 中没有 ${modelId} 的正面图`);
  const source = await loadAssetBytes(modelId, assets);

  const uniqueIds = [...new Set(ids)];
  const presets = uniqueIds.length > 0 ? uniqueIds.map((id) => {
    const preset = findPosePreset(id);
    if (!preset) throw new Error(`没有这个姿势预设：${id}；可选：${POSE_PRESETS.map((item) => item.id).join(', ')}`);
    return preset;
  }) : POSE_PRESETS;
  const unitCost = relayEstimateCostCny(config.relay);
  const totalCost = presets.length * unitCost;

  console.log(`模特：${definition.name}（${modelId}），原图 ${sourceAsset.file}`);
  for (const preset of presets) {
    console.log(`  ${preset.id} | ${preset.name} | ${preset.note}`);
  }
  console.log(`将生成 ${presets.length} 张；预计 ¥${totalCost.toFixed(2)}（每张 ¥${unitCost.toFixed(2)}）`);
  const candidateRoot = join(ROOT, 'fixtures', '_generated', 'model-poses', modelId);
  console.log(`候选目录：${candidateRoot}`);
  if (!execute) {
    console.log('当前是 dry-run，没有调用云端。确认后加 --execute 才会真实生成。');
    return 0;
  }

  let failures = 0;
  for (const preset of presets) {
    const outputDir = join(candidateRoot, preset.id);
    const candidateIndex = nextCandidateIndex(outputDir, preset.id);
    const outcome = await runPoseGeneration({
      modelId,
      preset,
      source: { bytes: source.bytes, mime: source.mime },
      config,
    });
    if (outcome.record.status !== 'succeeded' || !outcome.image) {
      failures += 1;
      console.log(`失败 ${preset.id}：${outcome.record.error ?? '未知错误'}`);
      continue;
    }
    mkdirSync(outputDir, { recursive: true });
    const outputFile = join(outputDir, `${preset.id}-${candidateIndex}.jpg`);
    writeFileSync(outputFile, outcome.image);
    console.log(`成功 ${preset.id}：${outputFile}`);
  }

  console.log('检查候选图后，把选中的图复制到 fixtures/models/ 并登记到 fixtures/models/poses.json；未登记的候选不会出现在页面。');
  return failures === 0 ? 0 : 1;
}

async function main(): Promise<void> {
  const [command = 'help', ...args] = process.argv.slice(2);
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return;
  }

  if (command === 'report') {
    console.log(writeReport());
    return;
  }

  const config = loadConfig();
  // 预览页“模型设置”保存的 settings.local.json 覆盖 .env 的中转配置（Key / 地址 / 模型 / 版本）。
  applyRelaySettings(config, new RelaySettingsStore(SETTINGS_FILE, { ...config.relay }));
  const assets = loadAssets();
  const cases = loadCases();

  let code = 0;
  if (command === 'doctor') code = commandDoctor(config, assets, cases);
  else if (command === 'list') code = commandList(cases);
  else if (command === 'plan') code = commandPlan(config, assets, cases, args);
  else if (command === 'run') code = await commandRun(config, assets, cases, args);
  else if (command === 'gen-samples') code = await commandGenSamples(config, args);
  else if (command === 'promote-sample') code = commandPromoteSample(args);
  else if (command === 'gen-poses') code = await commandGenPoses(config, assets, args);
  else throw new Error(`未知命令 "${command}"，运行 npm run m0 -- help 查看用法`);

  process.exitCode = code;
}

main().catch((error) => {
  console.error(`错误：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

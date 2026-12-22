import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { ROOT, type AppConfig } from './config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { normalizeSampleImage } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR, type SampleLedgerRecord } from './ledger.ts';
import { buildImagesEndpoint, generateOpenAiImage } from './providers/openai-images.ts';
import { SAMPLE_UNITS, findSampleUnit, type SampleUnit } from './sample-prompts.ts';

export const GENERATED_DIR = join(ROOT, 'fixtures', '_generated');

export interface SampleUnitPlan {
  unit: SampleUnit;
  existingIndices: number[];
  candidateIndices: number[];
}

export function unitDir(unitId: string): string {
  return join(GENERATED_DIR, unitId);
}

export function candidateFilePath(unitId: string, candidateIndex: number): string {
  return join(unitDir(unitId), `candidate-${candidateIndex}.jpg`);
}

export function listCandidateIndices(unitId: string): number[] {
  const dir = unitDir(unitId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => /^candidate-(\d+)\.jpg$/.exec(name)?.[1])
    .filter((value): value is string => Boolean(value))
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((a, b) => a - b);
}

export function planSampleUnit(unit: SampleUnit, force: boolean): SampleUnitPlan {
  const existingIndices = listCandidateIndices(unit.id);
  const startIndex = existingIndices.length > 0 ? Math.max(...existingIndices) + 1 : 1;
  const missingCount = Math.max(0, unit.candidates - existingIndices.length);
  const generateCount = force ? unit.candidates : missingCount;
  const candidateIndices = Array.from({ length: generateCount }, (_, offset) => startIndex + offset);
  return { unit, existingIndices, candidateIndices };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function relativeToRoot(path: string): string {
  return relative(ROOT, path).replaceAll('\\', '/');
}

function makeSampleRunId(unitId: string, candidateIndex: number): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  return `sample-${unitId}-c${candidateIndex}-${stamp}`;
}

export async function generateSampleCandidate(
  unit: SampleUnit,
  candidateIndex: number,
  config: AppConfig,
  model: string,
  unitCostCny: number,
): Promise<SampleLedgerRecord> {
  if (!config.sampleApiBaseUrl || !config.sampleApiKey) {
    throw new Error('缺少 SAMPLE_API_BASE_URL 或 SAMPLE_API_KEY');
  }

  ensureRunsDir();
  const runId = makeSampleRunId(unit.id, candidateIndex);
  const runDir = join(RUNS_DIR, 'samples', runId);
  mkdirSync(runDir, { recursive: true });

  const requestSnapshot = redactUrlsDeep({
    endpoint: buildImagesEndpoint(config.sampleApiBaseUrl),
    method: 'POST',
    model,
    prompt: unit.prompt,
    size: unit.size,
    n: 1,
  });
  writeJson(join(runDir, 'request.json'), requestSnapshot);

  const startedAtMs = Date.now();
  let status: SampleLedgerRecord['status'] = 'failed';
  let sourceFile: string | undefined;
  let error: string | undefined;
  let responseMeta: unknown;

  try {
    const result = await generateOpenAiImage({
      baseUrl: config.sampleApiBaseUrl,
      apiKey: config.sampleApiKey,
      model,
      prompt: unit.prompt,
      size: unit.size,
    });
    const normalized = await normalizeSampleImage(result.bytes, unit.width, unit.height, unit.background);

    const candidatePath = candidateFilePath(unit.id, candidateIndex);
    mkdirSync(dirname(candidatePath), { recursive: true });
    writeFileSync(candidatePath, normalized);
    sourceFile = relativeToRoot(candidatePath);

    const generatedAt = new Date().toISOString();
    writeJson(join(unitDir(unit.id), `candidate-${candidateIndex}.json`), {
      unitId: unit.id,
      candidateIndex,
      model,
      size: unit.size,
      prompt: unit.prompt,
      sourceFile,
      normalizedBytes: normalized.length,
      generatedAt,
      runId,
    });

    responseMeta = {
      source: result.source,
      durationMs: result.durationMs,
      normalizedBytes: normalized.length,
      response: result.meta,
    };
    status = 'succeeded';
  } catch (caught) {
    error = redactUrlsInText(describeError(caught));
    responseMeta = { error };
  }

  writeJson(join(runDir, 'response.json'), redactUrlsDeep(responseMeta));

  const record: SampleLedgerRecord = {
    kind: 'sample',
    runId,
    unitId: unit.id,
    candidateIndex,
    model,
    size: unit.size,
    status,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    estimatedCostCny: unitCostCny,
    sourceFile,
    error,
  };
  writeJson(join(runDir, 'summary.json'), record);
  appendLedger(record);
  return record;
}

export function promoteSampleCandidate(unitId: string, candidateIndex: number): {
  unit: SampleUnit;
  outputFile: string;
  sourceFile: string;
} {
  const unit = findSampleUnit(SAMPLE_UNITS, unitId);
  const candidatePath = candidateFilePath(unitId, candidateIndex);
  if (!existsSync(candidatePath)) {
    const available = listCandidateIndices(unitId);
    throw new Error(
      `候选 candidate-${candidateIndex}.jpg 不存在${available.length > 0 ? `，可用：${available.map((index) => `candidate-${index}`).join(', ')}` : ''}`,
    );
  }

  const destination = resolve(ROOT, unit.outputFile);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(candidatePath, destination);

  const selectionPath = join(GENERATED_DIR, 'selection.json');
  let selection: { selected: Record<string, unknown> } = { selected: {} };
  if (existsSync(selectionPath)) {
    const parsed = JSON.parse(readFileSync(selectionPath, 'utf8')) as { selected?: Record<string, unknown> };
    selection = { selected: parsed.selected ?? {} };
  }

  let candidateMeta: Record<string, unknown> = {};
  const metaPath = join(unitDir(unitId), `candidate-${candidateIndex}.json`);
  if (existsSync(metaPath)) {
    candidateMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
  }

  const sourceFile = relativeToRoot(candidatePath);
  selection.selected[unitId] = {
    unitId,
    candidateIndex,
    outputFile: unit.outputFile,
    sourceFile,
    model: candidateMeta.model,
    prompt: candidateMeta.prompt ?? unit.prompt,
    selectedAt: new Date().toISOString(),
  };
  writeJson(selectionPath, selection);

  return { unit, outputFile: unit.outputFile, sourceFile };
}

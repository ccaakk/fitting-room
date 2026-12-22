import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureRunsDir, RUNS_DIR } from './ledger.ts';
import type { RunRecord } from './types.ts';

export function loadRunRecords(): RunRecord[] {
  if (!existsSync(RUNS_DIR)) return [];
  return readdirSync(RUNS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(RUNS_DIR, entry.name, 'summary.json'))
    .filter((path) => existsSync(path))
    .map((path) => JSON.parse(readFileSync(path, 'utf8')) as unknown)
    // 姿势生成也有自己的 runs/pose-*/summary.json，但不属于试衣报告。
    .filter((record): record is RunRecord => {
      const kind = (record as { kind?: string }).kind;
      return kind === undefined || kind === 'tryon';
    })
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

function cell(value: string): string {
  return value.replaceAll('|', '\\|').replace(/\s+/g, ' ').trim();
}

function resultLink(record: RunRecord): string {
  if (!record.resultFile) return '—';
  const relative = record.resultFile.replace(/^runs\//, './');
  return `[查看](${relative})`;
}

export function renderReport(records: RunRecord[]): string {
  const lines: string[] = [
    '# M0 云端试衣验证记录',
    '',
    `生成时间：${new Date().toISOString()}`,
    '',
    '> 费用是按公开单价在调用前做的估算，失败调用也计入保守占用；实际金额以对应服务商账单为准。签名 URL 已从请求与响应记录中移除。',
    '',
  ];

  if (records.length === 0) {
    lines.push('还没有运行记录。');
    return `${lines.join('\n')}\n`;
  }

  lines.push('| 用例 | Provider | 模式 | 结果 | 耗时 | 预估费用 | 结果图 | 失败原因 |');
  lines.push('| --- | --- | --- | --- | ---: | ---: | --- | --- |');
  for (const record of records) {
    lines.push(
      `| ${cell(record.caseId)} | ${record.provider} | ${record.mode} | ${record.status === 'succeeded' ? '成功' : '失败'} | ${(record.durationMs / 1000).toFixed(1)}s | ¥${record.estimatedCostCny.toFixed(2)} | ${resultLink(record)} | ${cell(record.error ?? '—')} |`,
    );
  }

  const succeeded = records.filter((record) => record.status === 'succeeded').length;
  const failed = records.length - succeeded;
  const estimated = records.reduce((sum, record) => sum + record.estimatedCostCny, 0);
  lines.push('');
  lines.push(`合计：${records.length} 次调用，成功 ${succeeded}，失败 ${failed}，预估占用 ¥${estimated.toFixed(2)}。`);
  lines.push('');
  lines.push('每次运行的原始用例、脱敏请求、脱敏响应和耗时都在 `runs/<runId>/` 下。');
  return `${lines.join('\n')}\n`;
}

export function writeReport(): string {
  ensureRunsDir();
  const path = join(RUNS_DIR, 'report.md');
  writeFileSync(path, renderReport(loadRunRecords()), 'utf8');
  return path;
}

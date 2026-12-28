#!/usr/bin/env node
/*
 * 检查 m0/ 下代码文件是否超过模块行数预算。
 * 只读工作区，不依赖 git；legacy 文件使用 legacy-baseline.json 中固定的 maxLines。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(SCRIPT_DIR, '../../../..');
const DEFAULT_BASELINE = join(SCRIPT_DIR, 'legacy-baseline.json');

const BUDGETS = {
  'frontend-feature': { label: '前端功能模块', soft: 500, hard: 700 },
  'frontend-shared': { label: '前端共享纯逻辑', soft: 250, hard: 400 },
  backend: { label: '后端/脚本模块', soft: 300, hard: 500 },
  test: { label: '测试文件', soft: 400, hard: 600 },
  style: { label: '功能样式', soft: 400, hard: 600 },
  html: { label: 'HTML/模板', soft: 250, hard: 400 },
};

// 这三处只保留全生命周期的接线额度；其余 legacy 文件没有增长空间。
const WIRING_ALLOWANCES = new Map([
  ['m0/web/app.js', 30],
  ['m0/web/index.html', 20],
  ['m0/src/web.ts', 20],
]);

const SCAN_ROOTS = ['src', 'tests', 'web', 'scripts'];
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.css', '.html']);
const SKIP_DIRECTORY_NAMES = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'vendor',
  'third_party',
  'generated',
  '__generated__',
  'gen',
  'assets',
  'debug',
  '.cache',
  'tmp',
]);

function usage() {
  return [
    '用法: node check-line-budget.mjs [选项]',
    '',
    '选项:',
    '  --verbose          显示接近预警线的文件和 legacy 文件剩余额度',
    '  --root <dir>       指定仓库根目录（默认按脚本位置推导）',
    '  --baseline <file>  指定 legacy baseline 文件（默认同目录的 legacy-baseline.json）',
    '  --print-baseline   只打印当前树生成的 legacy baseline JSON，不写文件',
    '  --help             显示帮助',
  ].join('\n');
}

function parseArgs(argv) {
  const options = {
    verbose: false,
    printBaseline: false,
    help: false,
    root: DEFAULT_ROOT,
    baseline: DEFAULT_BASELINE,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--verbose') {
      options.verbose = true;
    } else if (arg === '--print-baseline') {
      options.printBaseline = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--root' || arg === '--baseline') {
      const value = argv[index + 1];
      if (!value) throw new Error(`${arg} 需要一个路径`);
      options[arg.slice(2)] = resolve(value);
      index += 1;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

function normalizeKey(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function countLines(text) {
  if (text.length === 0) return 0;
  let newlines = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) newlines += 1;
  }
  return newlines + (text.endsWith('\n') ? 0 : 1);
}

function shouldSkipFile(name) {
  const lower = name.toLowerCase();
  const extension = extname(lower);
  if (!SOURCE_EXTENSIONS.has(extension)) return true;
  if (lower.endsWith('.d.ts')) return true;
  if (/\.(?:min|bundle)\.[^.]+$/.test(lower)) return true;
  if (lower.includes('.generated.')) return true;
  return false;
}

function walk(directory, repoRoot, files) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      const lower = entry.name.toLowerCase();
      if (SKIP_DIRECTORY_NAMES.has(lower) || lower.startsWith('.')) continue;
      walk(fullPath, repoRoot, files);
    } else if (entry.isFile() && !shouldSkipFile(entry.name)) {
      const relPath = normalizeKey(relative(repoRoot, fullPath));
      files.push({ file: relPath, fullPath });
    }
  }
}

function classify(relPath) {
  if (relPath.startsWith('m0/tests/')) return 'test';
  const extension = extname(relPath).toLowerCase();
  if (extension === '.css') return 'style';
  if (extension === '.html') return 'html';
  const segments = relPath.split('/');
  if (segments[0] === 'm0' && segments[1] === 'web') {
    return segments.length === 3 ? 'frontend-shared' : 'frontend-feature';
  }
  return 'backend';
}

function scanTree(repoRoot) {
  if (!existsSync(join(repoRoot, 'm0', 'package.json'))) {
    throw new Error(`找不到仓库根目录（缺少 m0/package.json）: ${repoRoot}`);
  }
  const files = [];
  for (const rootName of SCAN_ROOTS) {
    const scanRoot = join(repoRoot, 'm0', rootName);
    if (existsSync(scanRoot)) walk(scanRoot, repoRoot, files);
  }
  files.sort((a, b) => a.file.localeCompare(b.file));
  return files.map(({ file, fullPath }) => {
    const category = classify(file);
    const budget = BUDGETS[category];
    return {
      file,
      lines: countLines(readFileSync(fullPath, 'utf8')),
      category,
      budget,
    };
  });
}

function buildBaseline(files) {
  const legacy = {};
  for (const entry of files) {
    if (entry.lines <= entry.budget.hard) continue;
    const allowance = WIRING_ALLOWANCES.get(entry.file) ?? 0;
    legacy[entry.file] = {
      baselineLines: entry.lines,
      allowance,
      maxLines: entry.lines + allowance,
    };
  }
  return { version: 1, legacy };
}

function loadBaseline(baselinePath) {
  let raw;
  try {
    raw = readFileSync(baselinePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(`缺少 baseline 文件: ${baselinePath}。先运行 --print-baseline 生成并保存。`);
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`baseline 不是合法 JSON: ${baselinePath}`);
  }
  if (!parsed || parsed.version !== 1 || !parsed.legacy || typeof parsed.legacy !== 'object') {
    throw new Error(`baseline 结构无效: ${baselinePath}`);
  }
  const legacy = new Map();
  for (const [key, entry] of Object.entries(parsed.legacy)) {
    if (!entry || !Number.isInteger(entry.maxLines) || entry.maxLines < 0) {
      throw new Error(`baseline 条目无效: ${key}`);
    }
    legacy.set(normalizeKey(key), entry);
  }
  return legacy;
}

function checkFiles(files, legacyEntries, verbose) {
  const failures = [];
  const warnings = [];
  const legacyInfo = [];

  for (const entry of files) {
    const legacy = legacyEntries.get(entry.file);
    if (legacy) {
      if (entry.lines > legacy.maxLines) {
        failures.push(
          `${entry.file}: ${entry.lines} 行，超过 legacy 上限 ${legacy.maxLines} 行` +
            `（基线 ${legacy.baselineLines ?? '?'}，接线额度 ${legacy.allowance ?? 0}）`,
        );
      } else if (verbose) {
        legacyInfo.push(
          `${entry.file}: ${entry.lines}/${legacy.maxLines} 行（剩余 ${legacy.maxLines - entry.lines} 行）`,
        );
      }
      continue;
    }

    if (entry.lines > entry.budget.hard) {
      failures.push(
        `${entry.file}: ${entry.lines} 行，超过${entry.budget.label}硬上限 ${entry.budget.hard} 行`,
      );
    } else if (verbose && entry.lines >= entry.budget.soft) {
      warnings.push(
        `${entry.file}: ${entry.lines} 行，达到${entry.budget.label}预警线 ${entry.budget.soft} 行` +
          `（硬上限 ${entry.budget.hard}）`,
      );
    }
  }

  return { failures, warnings, legacyInfo };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(usage());
    return 2;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }

  try {
    const files = scanTree(options.root);
    if (options.printBaseline) {
      console.log(JSON.stringify(buildBaseline(files), null, 2));
      return 0;
    }

    const legacyEntries = loadBaseline(options.baseline);
    const { failures, warnings, legacyInfo } = checkFiles(files, legacyEntries, options.verbose);
    const legacyCount = files.filter((entry) => legacyEntries.has(entry.file)).length;

    if (options.verbose) {
      for (const line of legacyInfo) console.log(`legacy ${line}`);
      for (const line of warnings) console.log(`预警 ${line}`);
    }
    for (const line of failures) console.error(`超限 ${line}`);

    if (failures.length > 0) {
      console.error(`行数预算检查失败：扫描 ${files.length} 个文件（legacy ${legacyCount} 个），${failures.length} 个超限。`);
      return 1;
    }
    console.log(`行数预算检查通过：扫描 ${files.length} 个文件（legacy ${legacyCount} 个）。`);
    return 0;
  } catch (error) {
    console.error(`行数预算检查无法运行：${error.message}`);
    return 2;
  }
}

process.exitCode = main();
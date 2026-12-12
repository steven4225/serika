import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWithManagedHome } from './test-home.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DESKTOP_ROOT = resolve(REPO_ROOT, 'apps/desktop');
const TEST_FILE_PATTERN = /\.test\.(?:ts|tsx|js|mjs)$/;

function splitArgs(argv) {
  const noBuild = argv.includes('--no-build');
  const filtered = argv.filter(arg => arg !== '--no-build');
  const dashIndex = filtered.indexOf('--');
  if (dashIndex === -1) return { files: filtered, extraArgs: [], noBuild };
  return {
    files: filtered.slice(0, dashIndex),
    extraArgs: filtered.slice(dashIndex + 1),
    noBuild,
  };
}

function suggestTestSibling(absPath) {
  const candidate = absPath.replace(/\.(ts|tsx|js|mjs)$/, '.test.$1');
  if (candidate !== absPath && existsSync(candidate)) {
    return relative(REPO_ROOT, candidate).split(sep).join('/');
  }
  return null;
}

export function classifyTestTargets(rawFiles, repoRoot = REPO_ROOT) {
  if (!rawFiles.length) {
    throw new Error('用法：pnpm test:file <测试文件路径...> [-- <node:test 参数>]\n示例：pnpm test:file packages/core/src/canonical-hash.test.ts');
  }
  const nodeTargets = [];
  const desktopTsxTargets = [];
  let needsRuntimeBuild = false;

  for (const raw of rawFiles) {
    const abs = resolve(repoRoot, raw);
    const rel = relative(repoRoot, abs).split(sep).join('/');
    if (rel.startsWith('../') || rel === '..') {
      throw new Error(`[test:file] 测试文件必须位于仓库内：${raw}`);
    }
    if (!existsSync(abs)) {
      throw new Error(`[test:file] 找不到测试文件：${rel}`);
    }
    if (!TEST_FILE_PATTERN.test(rel)) {
      const sibling = suggestTestSibling(abs);
      const hint = sibling ? `。如果你想跑对应单测，请执行：pnpm test:file ${sibling}` : '';
      throw new Error(`[test:file] 不是 *.test.{ts,tsx,js,mjs} 测试文件：${rel}${hint}`);
    }

    if (rel.startsWith('apps/desktop/src/') && /\.test\.tsx?$/.test(rel)) {
      needsRuntimeBuild = true;
      desktopTsxTargets.push(relative(resolve(repoRoot, 'apps/desktop'), abs).split(sep).join('/'));
      continue;
    }

    const runtimeSrcMatch = rel.match(/^(packages\/[^/]+|apps\/cli)\/src\/(.+)\.test\.ts$/);
    if (runtimeSrcMatch) {
      needsRuntimeBuild = true;
      nodeTargets.push(resolve(repoRoot, `${runtimeSrcMatch[1]}/dist/${runtimeSrcMatch[2]}.test.js`));
      continue;
    }

    if (/^(packages\/|apps\/|examples\/eval\/)/.test(rel)) {
      needsRuntimeBuild = true;
    }
    if (rel.endsWith('.ts') || rel.endsWith('.tsx')) {
      throw new Error(`[test:file] 暂不支持直接运行该路径下的 TypeScript 测试（请放到包 src/ 或 apps/desktop/src/）：${rel}`);
    }
    nodeTargets.push(abs);
  }

  return { nodeTargets, desktopTsxTargets, needsRuntimeBuild };
}

function buildRuntimeIfNeeded(repoRoot) {
  const tscResult = spawnSync('pnpm', ['build:runtime'], { cwd: repoRoot, stdio: 'inherit' });
  if (tscResult.status !== 0) {
    return tscResult.status ?? 1;
  }
  return 0;
}

async function runCommandIsolated(command, cwd = REPO_ROOT) {
  const wrapped = cwd === REPO_ROOT
    ? command
    : [process.execPath, '-e', 'process.chdir(process.argv[1]); const { spawnSync } = require("node:child_process"); const r = spawnSync(process.argv[2], process.argv.slice(3), { stdio: "inherit" }); process.exit(r.status ?? 1);', cwd, ...command];
  if (process.env.SERIKA_TEST_PROTECTED_ROOT && process.env.SERIKA_TEST_HOME) {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const direct = spawnSync(command[0], command.slice(1), { cwd, stdio: 'inherit', env: childEnv });
    return direct.status ?? 1;
  }
  return runWithManagedHome({
    home: process.env.SERIKA_TEST_HOME ?? '',
    command: wrapped,
  });
}

export async function runTestFiles(argv, repoRoot = REPO_ROOT) {
  const { files, extraArgs, noBuild } = splitArgs(argv);
  const { nodeTargets, desktopTsxTargets, needsRuntimeBuild } = classifyTestTargets(files, repoRoot);

  if (needsRuntimeBuild && !noBuild) {
    const buildStatus = buildRuntimeIfNeeded(repoRoot);
    if (buildStatus !== 0) return buildStatus;
  }

  for (const target of nodeTargets) {
    if (!existsSync(target)) {
      throw new Error(`[test:file] 编译后未找到目标产物：${relative(repoRoot, target)}`);
    }
  }

  if (nodeTargets.length > 0) {
    const code = await runCommandIsolated([process.execPath, '--test', ...extraArgs, ...nodeTargets], repoRoot);
    if (code !== 0) return code;
  }

  if (desktopTsxTargets.length > 0) {
    const desktopRoot = resolve(repoRoot, 'apps/desktop');
    const code = await runCommandIsolated(
      [process.execPath, '--import', 'tsx', '--test', ...extraArgs, ...desktopTsxTargets],
      desktopRoot,
    );
    if (code !== 0) return code;
  }

  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await runTestFiles(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

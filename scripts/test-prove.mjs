import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokenize } from './js-tokens.mjs';

const DEFAULT_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TEST_FILE_RE = /\.test\.(?:ts|tsx|js|mjs)$/;
const PROD_CODE_RE = /\.(?:ts|tsx|js|mjs)$/;
const IGNORED_PROD_RE = /(?:^|\/)(?:electron\.vite\.config|vite\.[^/]*config)\.[^/]+$|\.d\.ts$/;
const MAX_MUTANTS = 6;
const TEST_TIMEOUT_MS = 45_000;

function tryGit(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function resolveMergeBase(root, requestedBase) {
  const candidates = requestedBase ? [requestedBase] : ['origin/main', 'main', 'HEAD~1'];
  for (const ref of candidates) {
    if (tryGit(root, ['rev-parse', '--verify', `${ref}^{commit}`])) {
      const mb = tryGit(root, ['merge-base', ref, 'HEAD']);
      if (mb) return mb;
    }
  }
  throw new Error('[test:prove] 无法解析基准分支（请传入 --base <git-ref>，或确保 origin/main 存在）。');
}

function collectChangedPaths(root, mergeBase) {
  const committed = (tryGit(root, ['diff', '--name-status', `${mergeBase}...HEAD`]) ?? '').split('\n').filter(Boolean);
  const working = (tryGit(root, ['diff', '--name-status', mergeBase]) ?? '').split('\n').filter(Boolean);
  const untracked = (tryGit(root, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n').filter(Boolean);

  const statusByFile = new Map();
  for (const line of [...committed, ...working]) {
    const parts = line.split('\t');
    statusByFile.set(parts[parts.length - 1], parts[0][0]);
  }
  for (const file of untracked) {
    if (!statusByFile.has(file)) statusByFile.set(file, 'A');
  }

  const testFiles = [];
  const prodFiles = [];
  for (const [file, code] of statusByFile.entries()) {
    if (code === 'D') continue;
    if (TEST_FILE_RE.test(file)) {
      testFiles.push(file);
    } else if (PROD_CODE_RE.test(file) && !IGNORED_PROD_RE.test(file) && !file.startsWith('docs/')) {
      prodFiles.push(file);
    }
  }
  return { statusByFile, testFiles, prodFiles };
}

function parseChangedLineNumbers(diffText) {
  const changed = new Set();
  for (const line of diffText.split('\n')) {
    const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let k = 0; k < count; k += 1) changed.add(start + k);
  }
  return changed;
}

export function generateMutationsForSource(relPath, source, changedLines) {
  const tokens = tokenize(source, relPath);
  const rawLines = source.split('\n');
  const candidates = [];

  // Identify loop header paren ranges (`while (...)`, `for (...)`) so we never create infinite loops
  const loopParenRanges = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type === 'ident' && (tokens[i].text === 'while' || tokens[i].text === 'for')) {
      if (tokens[i + 1]?.text === '(' && tokens[i + 1].match !== undefined) {
        loopParenRanges.push([i + 1, tokens[i + 1].match]);
      }
    }
  }
  const inLoopHeader = idx => loopParenRanges.some(([s, e]) => idx >= s && idx <= e);
  const onChangedLine = line => (!changedLines || changedLines.has(line)) && !rawLines[line - 1]?.includes('process.platform');

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!onChangedLine(tok.line) || inLoopHeader(i)) continue;

    // 1. `if (cond)` -> force condition false / true
    if (tok.type === 'ident' && tok.text === 'if' && tokens[i + 1]?.text === '(' && tokens[i + 1].match !== undefined) {
      const openP = i + 1;
      const closeP = tokens[openP].match;
      if (closeP > openP + 1) {
        const condStart = tokens[openP + 1].start;
        const condEnd = tokens[closeP - 1].end;
        const orig = source.slice(condStart, condEnd).trim();
        if (orig !== 'false' && orig !== 'true' && !orig.includes('process.platform')) {
          candidates.push({
            file: relPath,
            line: tok.line,
            description: `if (${orig.slice(0, 40)}) -> if (false)`,
            mutated: `${source.slice(0, condStart)}false${source.slice(condEnd)}`,
          });
          candidates.push({
            file: relPath,
            line: tok.line,
            description: `if (${orig.slice(0, 40)}) -> if (true)`,
            mutated: `${source.slice(0, condStart)}true${source.slice(condEnd)}`,
          });
        }
      }
      continue;
    }

    // 2. Comparison / equality operator flips
    const OP_FLIPS = {
      '===': '!==',
      '!==': '===',
      '==': '!=',
      '!=': '==',
      '<': '>=',
      '<=': '>',
      '>': '<=',
      '>=': '<',
    };
    if (tok.type === 'punct' && OP_FLIPS[tok.text]) {
      const replacement = OP_FLIPS[tok.text];
      candidates.push({
        file: relPath,
        line: tok.line,
        description: `运算符 ${tok.text} -> ${replacement}`,
        mutated: `${source.slice(0, tok.start)}${replacement}${source.slice(tok.end)}`,
      });
      continue;
    }

    // 3. `return <literal / negation>` sabotage
    if (tok.type === 'ident' && tok.text === 'return' && tokens[i + 1]) {
      const next = tokens[i + 1];
      if (next.type === 'punct' && (next.text === ';' || next.text === '}')) continue;
      if (next.type === 'ident' && (next.text === 'true' || next.text === 'false')) {
        const flipped = next.text === 'true' ? 'false' : 'true';
        candidates.push({
          file: relPath,
          line: tok.line,
          description: `return ${next.text} -> return ${flipped}`,
          mutated: `${source.slice(0, next.start)}${flipped}${source.slice(next.end)}`,
        });
      } else if (next.type === 'number' && !Number.isNaN(next.value)) {
        const flipped = next.value === 0 ? '1' : '0';
        candidates.push({
          file: relPath,
          line: tok.line,
          description: `return ${next.text} -> return ${flipped}`,
          mutated: `${source.slice(0, next.start)}${flipped}${source.slice(next.end)}`,
        });
      } else if (next.type === 'string') {
        const flipped = next.value === '__serika_mutant__' ? '"__serika_alt__"' : '"__serika_mutant__"';
        candidates.push({
          file: relPath,
          line: tok.line,
          description: `return ${next.text} -> return ${flipped}`,
          mutated: `${source.slice(0, next.start)}${flipped}${source.slice(next.end)}`,
        });
      } else if (next.type === 'punct' && next.text === '!' && tokens[i + 2]) {
        candidates.push({
          file: relPath,
          line: tok.line,
          description: '移除 return 后的逻辑取反 !',
          mutated: `${source.slice(0, next.start)} ${source.slice(next.end)}`,
        });
      }
    }
  }

  return candidates;
}

function selectDiverseMutants(allCandidates, limit = MAX_MUTANTS) {
  if (allCandidates.length <= limit) return allCandidates;
  const byFile = new Map();
  for (const item of allCandidates) {
    if (!byFile.has(item.file)) byFile.set(item.file, []);
    byFile.get(item.file).push(item);
  }
  const buckets = [...byFile.values()];
  const selected = [];
  const usedLineKeys = new Set();
  let pass = 0;
  while (selected.length < limit) {
    let addedInPass = false;
    for (const bucket of buckets) {
      const candidate = bucket.find(item => !selected.includes(item) && (pass > 0 || !usedLineKeys.has(`${item.file}:${item.line}`)));
      if (!candidate) continue;
      usedLineKeys.add(`${candidate.file}:${candidate.line}`);
      selected.push(candidate);
      addedInPass = true;
      if (selected.length >= limit) break;
    }
    if (!addedInPass) break;
    pass += 1;
  }
  return selected;
}

function isMissingSymbolOutput(output) {
  return /ERR_MODULE_NOT_FOUND|Cannot find module|does not provide an export named|is not a function|is not exported/i.test(output);
}

function runtimeDistTarget(wtDir, relPath) {
  const m = relPath.match(/^(packages\/[^/]+|apps\/cli)\/src\/(.+)\.ts$/);
  if (!m) return null;
  return resolve(wtDir, `${m[1]}/dist/${m[2]}.js`);
}

async function syncWorkingTreeToScratch(srcRoot, wtDir) {
  const modified = (tryGit(srcRoot, ['diff', '--name-status', 'HEAD']) ?? '').split('\n').filter(Boolean);
  const untracked = (tryGit(srcRoot, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n').filter(Boolean);

  for (const line of modified) {
    const parts = line.split('\t');
    const code = parts[0][0];
    const rel = parts[parts.length - 1];
    const dst = resolve(wtDir, rel);
    if (code === 'D') {
      await rm(dst, { force: true });
    } else if (existsSync(resolve(srcRoot, rel))) {
      await mkdir(dirname(dst), { recursive: true });
      await cp(resolve(srcRoot, rel), dst);
    }
  }
  for (const rel of untracked) {
    const src = resolve(srcRoot, rel);
    const dst = resolve(wtDir, rel);
    if (existsSync(src)) {
      await mkdir(dirname(dst), { recursive: true });
      await cp(src, dst);
    }
  }
}

function execCmd(cwd, cmd, args, timeout = TEST_TIMEOUT_MS) {
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    env: childEnv,
  });
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const timedOut = res.error?.code === 'ETIMEDOUT' || res.signal === 'SIGTERM';
  return {
    ok: !timedOut && res.status === 0,
    status: timedOut ? 124 : (res.status ?? 1),
    timedOut,
    output: combined,
  };
}

export async function proveTests({ repoRoot = DEFAULT_ROOT, base = '', explicitTests = [] } = {}) {
  const mergeBase = resolveMergeBase(repoRoot, base);
  const { testFiles: detectedTests, prodFiles } = collectChangedPaths(repoRoot, mergeBase);
  const testFiles = explicitTests.length > 0 ? explicitTests : detectedTests;

  if (testFiles.length === 0) {
    if (prodFiles.length > 0) {
      return {
        ok: false,
        reason: 'NO_TESTS_FOR_CHANGES',
        message: `❌ [test:prove] 检测到业务代码改动（${prodFiles.join(', ')}），但没有任何新增或修改的测试文件可供验真。`,
      };
    }
    return { ok: true, skipped: true, message: 'ℹ️ [test:prove] 当前无业务或测试改动，无需回退验真。' };
  }

  const scratchRoot = await mkdtemp(join(tmpdir(), 'serika-prove-'));
  const wtDir = join(scratchRoot, 'wt');

  try {
    execFileSync('git', ['worktree', 'add', '--detach', wtDir, 'HEAD'], { cwd: repoRoot, stdio: 'ignore' });
    await syncWorkingTreeToScratch(repoRoot, wtDir);

    const isMonorepo = existsSync(join(wtDir, 'pnpm-lock.yaml')) && existsSync(join(wtDir, 'scripts/test-file.mjs'));
    if (isMonorepo) {
      let install = execCmd(wtDir, 'pnpm', ['install', '--frozen-lockfile', '--offline'], 120_000);
      if (!install.ok) {
        install = execCmd(wtDir, 'pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], 120_000);
      }
      if (!install.ok) {
        return { ok: false, reason: 'INSTALL_FAILED', message: `❌ [test:prove] 临时工作区依赖安装失败：\n${install.output}` };
      }
    }

    const touchesDesktop = [...prodFiles, ...testFiles].some(f => f.startsWith('apps/desktop/'));

    const runTargetTests = ({ noBuild }) => {
      if (isMonorepo) {
        const args = ['--no-warnings', 'scripts/test-file.mjs', ...(noBuild ? ['--no-build'] : []), ...testFiles];
        return execCmd(wtDir, process.execPath, args, TEST_TIMEOUT_MS);
      }
      return execCmd(wtDir, process.execPath, ['--no-warnings', '--test', ...testFiles], TEST_TIMEOUT_MS);
    };

    // Stage 1: Current code must pass tests (and typecheck if desktop touched)
    const stage1 = runTargetTests({ noBuild: false });
    if (!stage1.ok) {
      return {
        ok: false,
        reason: 'CURRENT_TESTS_FAILED',
        message: `❌ [test:prove] 目标测试在当前代码下未通过，请先修绿当前测试：\n${stage1.output}`,
      };
    }
    if (isMonorepo && touchesDesktop) {
      const tc = execCmd(wtDir, 'pnpm', ['--filter', '@serika/desktop', 'typecheck'], 60_000);
      if (!tc.ok) {
        return { ok: false, reason: 'CURRENT_TYPECHECK_FAILED', message: `❌ [test:prove] 当前桌面端 typecheck 未通过：\n${tc.output}` };
      }
    }

    if (prodFiles.length === 0) {
      return {
        ok: true,
        reason: 'TEST_ONLY_GREEN',
        message: `✅ [test:prove] 本次仅包含测试文件变更（${testFiles.join(', ')}），已在隔离环境中验证通过。`,
      };
    }

    // Snapshot current production files & collect changed lines for Stage 3
    const currentProdContents = new Map();
    const allMutationCandidates = [];
    for (const file of prodFiles) {
      const abs = join(wtDir, file);
      if (!existsSync(abs)) continue;
      const text = await readFile(abs, 'utf8');
      currentProdContents.set(file, text);

      const existedOnBase = tryGit(wtDir, ['cat-file', '-e', `${mergeBase}:${file}`]) !== null;
      let changedLines = null;
      if (existedOnBase) {
        const diff = tryGit(wtDir, ['diff', '-U0', mergeBase, '--', file]) ?? '';
        changedLines = parseChangedLineNumbers(diff);
      }
      allMutationCandidates.push(...generateMutationsForSource(file, text, changedLines));
    }

    // Stage 2: Base Revert Probe
    let baseRevertKilled = false;
    let baseRevertInconclusive = false;

    for (const file of prodFiles) {
      const abs = join(wtDir, file);
      const baseBlob = tryGit(wtDir, ['show', `${mergeBase}:${file}`]);
      if (baseBlob === null) {
        await rm(abs, { force: true });
        const distJs = runtimeDistTarget(wtDir, file);
        if (distJs) await rm(distJs, { force: true });
      } else {
        // Preserve trailing newline deleted by trim() in tryGit
        const rawBase = execFileSync('git', ['show', `${mergeBase}:${file}`], { cwd: wtDir, encoding: 'utf8' });
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, rawBase);
      }
    }

    let revertCompileOk = true;
    if (isMonorepo) {
      const buildRes = execCmd(wtDir, 'pnpm', ['build:runtime'], 60_000);
      if (!buildRes.ok) revertCompileOk = false;
      if (revertCompileOk && touchesDesktop) {
        const desktopTc = execCmd(wtDir, 'pnpm', ['--filter', '@serika/desktop', 'typecheck'], 60_000);
        if (!desktopTc.ok) revertCompileOk = false;
      }
    }

    if (!revertCompileOk) {
      baseRevertInconclusive = true;
    } else {
      const revertRun = runTargetTests({ noBuild: isMonorepo });
      if (revertRun.ok) {
        return {
          ok: false,
          reason: 'FAKE_TEST_BASE_REVERT_PASSED',
          message:
            `❌ [FAKE_TEST_DETECTED] 回退业务代码（${prodFiles.join(', ')}）到基准版本后，你的新测试（${testFiles.join(', ')}）依然编译并全部通过！\n` +
            `  原因：该测试并未真实验证本次业务改动（常见于只测了 Mock 替身、恒真条件或原本就通过的旧路径）。\n` +
            `  修复方法：调用真实被测模块，针对本次修改前会失败、修改后才通过的真实输入与边界做精确断言。`,
        };
      }
      if (isMissingSymbolOutput(revertRun.output)) {
        baseRevertInconclusive = true;
      } else {
        baseRevertKilled = true;
      }
    }

    // Restore current production files & rebuild runtime dist once for fast Stage 3 mutations
    for (const [file, content] of currentProdContents.entries()) {
      const abs = join(wtDir, file);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content);
    }
    if (isMonorepo) {
      const rebuild = execCmd(wtDir, 'pnpm', ['build:runtime'], 60_000);
      if (!rebuild.ok) {
        return { ok: false, reason: 'REBUILD_FAILED', message: `❌ [test:prove] 恢复当前代码重编译失败：\n${rebuild.output}` };
      }
    }

    // Stage 3: Diff-Scoped Code Mutation Probe
    const mutants = selectDiverseMutants(allMutationCandidates, MAX_MUTANTS);
    let killed = 0;
    const survived = [];

    for (const mutant of mutants) {
      const distTarget = isMonorepo ? runtimeDistTarget(wtDir, mutant.file) : null;
      if (distTarget && existsSync(distTarget)) {
        const origDist = await readFile(distTarget, 'utf8');
        let transpiled;
        try {
          transpiled = stripTypeScriptTypes(mutant.mutated, { mode: 'transform' });
        } catch {
          try {
            transpiled = stripTypeScriptTypes(mutant.mutated, { mode: 'strip' });
          } catch {
            continue;
          }
        }
        await writeFile(distTarget, transpiled);
        try {
          const run = runTargetTests({ noBuild: true });
          if (!run.ok) killed += 1;
          else survived.push(mutant);
        } finally {
          await writeFile(distTarget, origDist);
        }
      } else {
        const abs = join(wtDir, mutant.file);
        const origSrc = currentProdContents.get(mutant.file);
        await writeFile(abs, mutant.mutated);
        try {
          const run = runTargetTests({ noBuild: true });
          if (!run.ok) killed += 1;
          else survived.push(mutant);
        } finally {
          await writeFile(abs, origSrc);
        }
      }
    }

    if (mutants.length > 0 && killed === 0) {
      const list = survived.map(s => `  - ${s.file}:${s.line} (${s.description})`).join('\n');
      return {
        ok: false,
        reason: 'FAKE_TEST_ALL_MUTANTS_SURVIVED',
        message:
          `❌ [FAKE_TEST_DETECTED] 对本次改动的业务代码施加了 ${mutants.length} 处逻辑破坏（翻转条件 / 篡改返回值），新测试居然 100% 照样通过（0/${mutants.length} 被捕获）：\n${list}\n` +
          `  修复方法：测试只导入或调用了新函数却没有校验真实结果/副作用；请补充正反分支与破坏性输入的精确断言。`,
      };
    }

    if (baseRevertInconclusive && mutants.length > 0 && killed * 2 < mutants.length) {
      const list = survived.map(s => `  - ${s.file}:${s.line} (${s.description})`).join('\n');
      return {
        ok: false,
        reason: 'WEAK_TEST_LOW_MUTATION_SCORE',
        message:
          `❌ [WEAK_TEST_DETECTED] 新增符号无法仅靠回退旧版验真，而在改动行变异测试中仅捕获了 ${killed}/${mutants.length} 处破坏（低于 50%），以下分支完全未被测试覆盖：\n${list}\n` +
          `  修复方法：为上述存活分支补充边界与负例断言。`,
      };
    }

    const summaryParts = [];
    if (baseRevertKilled) summaryParts.push('旧版代码回退已复现失败');
    else if (baseRevertInconclusive) summaryParts.push('基准版本含新增符号/签名变更');
    if (mutants.length > 0) summaryParts.push(`改动逻辑变异捕获 ${killed}/${mutants.length}`);

    let msg = `✅ [test:prove] 测试真实性验证通过（${summaryParts.join('，')}）。`;
    if (survived.length > 0) {
      msg += `\nℹ️ 提示：仍有 ${survived.length} 处边界分支变异未被触发，可按需补强：\n` +
        survived.map(s => `  - ${s.file}:${s.line} (${s.description})`).join('\n');
    }
    return { ok: true, baseRevertKilled, killed, totalMutants: mutants.length, survived, message: msg };
  } finally {
    tryGit(repoRoot, ['worktree', 'remove', '--force', wtDir]);
    await rm(scratchRoot, { recursive: true, force: true });
  }
}

function parseCli(argv) {
  let repoRoot = DEFAULT_ROOT;
  let base = '';
  const explicitTests = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--repo' && argv[i + 1]) {
      repoRoot = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--base' && argv[i + 1]) {
      base = argv[i + 1];
      i += 1;
    } else if (!argv[i].startsWith('--')) {
      explicitTests.push(argv[i]);
    }
  }
  return { repoRoot, base, explicitTests };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCli(process.argv.slice(2));
    const result = await proveTests(opts);
    if (result.ok) {
      console.log(result.message);
    } else {
      console.error(result.message);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidJsSyntax, readDottedCallee, tokenizeJsCode, transpileToJs } from './js-tokens.mjs';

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
  const working = (tryGit(root, ['diff', '--no-renames', '--name-status', mergeBase]) ?? '').split('\n').filter(Boolean);
  const untracked = (tryGit(root, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n').filter(Boolean);

  const statusByFile = new Map();
  for (const line of working) {
    const [rawCode, file] = line.split('\t');
    if (rawCode && file) statusByFile.set(file, rawCode[0]);
  }
  for (const file of untracked) {
    if (!statusByFile.has(file)) statusByFile.set(file, 'A');
  }

  const testFiles = [];
  const prodFiles = [];
  const deletedProdFiles = [];
  for (const [file, code] of statusByFile.entries()) {
    const isTest = TEST_FILE_RE.test(file);
    const isProd = !isTest && PROD_CODE_RE.test(file) && !IGNORED_PROD_RE.test(file) && !file.startsWith('docs/');
    if (code === 'D') {
      if (isProd) deletedProdFiles.push(file);
      continue;
    }
    if (isTest) testFiles.push(file);
    else if (isProd) prodFiles.push(file);
  }
  return { statusByFile, testFiles, prodFiles, deletedProdFiles };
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

const CONTINUATION_PUNCTS = new Set([
  '.', '?.', '+', '-', '*', '/', '%', '&&', '||', '??', '?', ':', '=', '+=', '-=', '*=', '/=',
  '==', '!=', '===', '!==', '<', '<=', '>', '>=', '&', '|', '^', '=>',
]);

function findStatementEndIdx(tokens, startIdx, blockCloseIdx) {
  let k = startIdx;
  const startGenLine = tokens[startIdx].genLine;
  while (k < blockCloseIdx) {
    const cur = tokens[k];
    if (cur.type === 'punct' && (cur.text === '(' || cur.text === '{' || cur.text === '[') && cur.match !== undefined && cur.match < blockCloseIdx) {
      k = cur.match + 1;
      continue;
    }
    if (cur.type === 'punct' && cur.text === ';') {
      return k;
    }
    // ASI newline boundary when next token is on a new generated line and neither side is a continuation punctuator
    if (
      k > startIdx &&
      tokens[k + 1] &&
      tokens[k + 1].genLine > Math.max(startGenLine, cur.genLine) &&
      !(cur.type === 'punct' && (CONTINUATION_PUNCTS.has(cur.text) || cur.text === ',')) &&
      !(tokens[k + 1].type === 'punct' && CONTINUATION_PUNCTS.has(tokens[k + 1].text))
    ) {
      return k;
    }
    k += 1;
  }
  return blockCloseIdx - 1;
}

function findExpressionEndIdx(tokens, startIdx, limitIdx = tokens.length) {
  let k = startIdx;
  while (k < limitIdx) {
    const cur = tokens[k];
    if (cur.type === 'punct' && (cur.text === '(' || cur.text === '{' || cur.text === '[') && cur.match !== undefined && cur.match < limitIdx) {
      k = cur.match + 1;
      continue;
    }
    if (cur.type === 'punct' && (cur.text === ';' || cur.text === ',' || cur.text === ')' || cur.text === ']' || cur.text === '}')) {
      return Math.max(startIdx, k - 1);
    }
    if (
      k > startIdx &&
      tokens[k + 1] &&
      tokens[k + 1].genLine > cur.genLine &&
      !(cur.type === 'punct' && CONTINUATION_PUNCTS.has(cur.text)) &&
      !(tokens[k + 1].type === 'punct' && (CONTINUATION_PUNCTS.has(tokens[k + 1].text) || tokens[k + 1].text === '(' || tokens[k + 1].text === '['))
    ) {
      return k;
    }
    k += 1;
  }
  return limitIdx - 1;
}

function findMatchingTernaryColonIdx(tokens, questionIdx, limitIdx = tokens.length) {
  let depth = 0;
  let k = questionIdx + 1;
  while (k < limitIdx) {
    const cur = tokens[k];
    if (cur.type === 'punct' && (cur.text === '(' || cur.text === '{' || cur.text === '[') && cur.match !== undefined && cur.match < limitIdx) {
      k = cur.match + 1;
      continue;
    }
    if (cur.type === 'punct') {
      if (cur.text === '?') {
        depth += 1;
      } else if (cur.text === ':') {
        if (depth === 0) return k;
        depth -= 1;
      } else if (depth === 0 && (cur.text === ';' || cur.text === ')' || cur.text === ']' || cur.text === '}')) {
        return -1;
      }
    }
    k += 1;
  }
  return -1;
}

function findStatementBlocks(tokens) {
  const blocks = [];
  const BLOCK_PREV_PUNCTS = new Set([')', '=>']);
  const BLOCK_PREV_KEYWORDS = new Set(['else', 'try', 'finally', 'do']);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'punct' || t.text !== '{' || t.match === undefined) continue;
    const prev = tokens[i - 1];
    if (!prev) continue;
    if (
      (prev.type === 'punct' && BLOCK_PREV_PUNCTS.has(prev.text)) ||
      (prev.type === 'ident' && BLOCK_PREV_KEYWORDS.has(prev.text))
    ) {
      blocks.push([i, t.match]);
    }
  }
  return blocks;
}

export function hasExecutableRuntimeCode(rawSource, relPath = 'file.ts', changedLines = null) {
  try {
    const { code, lookupLine } = transpileToJs(rawSource, relPath);
    const tokens = tokenizeJsCode(code, lookupLine);
    if (!changedLines) return tokens.length > 0;
    if (changedLines.size === 0) return false;
    return tokens.some(t => changedLines.has(t.line));
  } catch {
    return false;
  }
}

export function generateMutationsForSource(relPath, rawSource, changedLines) {
  let jsCode;
  let lookupLine;
  try {
    const transpiled = transpileToJs(rawSource, relPath);
    jsCode = transpiled.code;
    lookupLine = transpiled.lookupLine;
  } catch {
    return [];
  }

  const tokens = tokenizeJsCode(jsCode, lookupLine);
  const rawLines = rawSource.split('\n');
  const candidates = [];
  const seenMutated = new Set();

  function addCandidate(line, description, mutatedJs) {
    if (seenMutated.has(mutatedJs) || mutatedJs === jsCode) return;
    if (!isValidJsSyntax(mutatedJs)) return;
    seenMutated.add(mutatedJs);
    candidates.push({ file: relPath, line, description, mutated: mutatedJs });
  }

  const loopParenRanges = [];
  const loopBodyRanges = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type === 'ident' && (tokens[i].text === 'while' || tokens[i].text === 'for')) {
      if (tokens[i + 1]?.text === '(' && tokens[i + 1].match !== undefined) {
        const closeP = tokens[i + 1].match;
        loopParenRanges.push([i + 1, closeP]);
        const bodyTok = tokens[closeP + 1];
        if (bodyTok?.text === '{' && bodyTok.match !== undefined) {
          loopBodyRanges.push([closeP + 1, bodyTok.match]);
        } else if (bodyTok) {
          loopBodyRanges.push([closeP + 1, findStatementEndIdx(tokens, closeP + 1, tokens.length)]);
        }
      }
    } else if (tokens[i].type === 'ident' && tokens[i].text === 'do' && tokens[i + 1]?.text === '{' && tokens[i + 1].match !== undefined) {
      loopBodyRanges.push([i + 1, tokens[i + 1].match]);
    }
  }
  const inLoopHeader = idx => loopParenRanges.some(([s, e]) => idx >= s && idx <= e);
  const inLoopBody = idx => loopBodyRanges.some(([s, e]) => idx >= s && idx <= e);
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
        const orig = jsCode.slice(condStart, condEnd).trim();
        if (orig !== 'false' && orig !== 'true') {
          addCandidate(tok.line, `if (${orig.slice(0, 40)}) -> if (false)`, `${jsCode.slice(0, condStart)}false${jsCode.slice(condEnd)}`);
          addCandidate(tok.line, `if (${orig.slice(0, 40)}) -> if (true)`, `${jsCode.slice(0, condStart)}true${jsCode.slice(condEnd)}`);
        }
      }
      continue;
    }

    // 2. Comparison / equality / logical operator flips (safe on pure transpiled JS: no TS generics or JSX tags exist!)
    const OP_FLIPS = {
      '===': '!==',
      '!==': '===',
      '==': '!=',
      '!=': '==',
      '<': '>=',
      '<=': '>',
      '>': '<=',
      '>=': '<',
      '&&': '||',
      '||': '&&',
    };
    if (tok.type === 'punct' && OP_FLIPS[tok.text]) {
      const replacement = OP_FLIPS[tok.text];
      addCandidate(tok.line, `运算符 ${tok.text} -> ${replacement}`, `${jsCode.slice(0, tok.start)}${replacement}${jsCode.slice(tok.end)}`);
      continue;
    }

    // 2b. Ternary conditional `cond ? consequent : alternate` branch collapse
    if (tok.type === 'punct' && tok.text === '?') {
      const colonIdx = findMatchingTernaryColonIdx(tokens, i);
      if (colonIdx > i + 1 && colonIdx + 1 < tokens.length) {
        const consStart = tokens[i + 1].start;
        const consEnd = tokens[colonIdx - 1].end;
        const altStartTok = tokens[colonIdx + 1];
        const altEndIdx = findExpressionEndIdx(tokens, colonIdx + 1);
        const altEndTok = tokens[altEndIdx];
        if (altStartTok && altEndTok && altEndTok.end >= altStartTok.start && consEnd > consStart) {
          const consText = jsCode.slice(consStart, consEnd).trim();
          const altText = jsCode.slice(altStartTok.start, altEndTok.end).trim();
          if (consText && altText && consText !== altText) {
            addCandidate(
              tok.line,
              `三元分支 ? ${consText.slice(0, 20)} : ${altText.slice(0, 20)} -> 恒走假分支`,
              `${jsCode.slice(0, consStart)}(${altText})${jsCode.slice(consEnd)}`,
            );
            addCandidate(
              tok.line,
              `三元分支 ? ${consText.slice(0, 20)} : ${altText.slice(0, 20)} -> 恒走真分支`,
              `${jsCode.slice(0, altStartTok.start)}(${consText})${jsCode.slice(altEndTok.end)}`,
            );
          }
        }
      }
      continue;
    }

    // 2c. Concise arrow function expression body `(...) => <expr>` (covers arrow React components, selectors, formatters)
    if (tok.type === 'punct' && tok.text === '=>' && tokens[i + 1] && !(tokens[i + 1].type === 'punct' && tokens[i + 1].text === '{')) {
      const bodyFirst = tokens[i + 1];
      const bodyEndIdx = findExpressionEndIdx(tokens, i + 1);
      const bodyEndTok = tokens[bodyEndIdx];
      if (bodyEndTok && bodyEndTok.end >= bodyFirst.start) {
        if (bodyEndIdx === i + 1 && bodyFirst.type === 'ident' && (bodyFirst.text === 'true' || bodyFirst.text === 'false')) {
          const flipped = bodyFirst.text === 'true' ? 'false' : 'true';
          addCandidate(tok.line, `=> ${bodyFirst.text} -> => ${flipped}`, `${jsCode.slice(0, bodyFirst.start)}${flipped}${jsCode.slice(bodyFirst.end)}`);
        } else if (bodyEndIdx === i + 1 && bodyFirst.type === 'number' && !Number.isNaN(bodyFirst.value)) {
          const flipped = bodyFirst.value === 0 ? '1' : '0';
          addCandidate(tok.line, `=> ${bodyFirst.text} -> => ${flipped}`, `${jsCode.slice(0, bodyFirst.start)}${flipped}${jsCode.slice(bodyFirst.end)}`);
        } else if (bodyEndIdx === i + 1 && bodyFirst.type === 'string') {
          const flipped = bodyFirst.value === '__serika_mutant__' ? '"__serika_alt__"' : '"__serika_mutant__"';
          addCandidate(tok.line, `=> ${bodyFirst.text} -> => ${flipped}`, `${jsCode.slice(0, bodyFirst.start)}${flipped}${jsCode.slice(bodyFirst.end)}`);
        } else if (!(bodyEndIdx === i + 1 && bodyFirst.type === 'ident' && (bodyFirst.text === 'null' || bodyFirst.text === 'undefined'))) {
          const preview = jsCode.slice(bodyFirst.start, bodyEndTok.end).replace(/\s+/g, ' ').slice(0, 32);
          addCandidate(tok.line, `=> ${preview} -> => null`, `${jsCode.slice(0, bodyFirst.start)}null${jsCode.slice(bodyEndTok.end)}`);
        }
      }
      continue;
    }

    // 3. `return <expr>` sabotage (primitives, negations, AND object/call/identifier expressions)
    if (tok.type === 'ident' && tok.text === 'return' && tokens[i + 1]) {
      const next = tokens[i + 1];
      if (next.type === 'punct' && (next.text === ';' || next.text === '}')) continue;
      if (next.genLine > tok.genLine) continue; // bare `return` with ASI

      if (next.type === 'ident' && (next.text === 'true' || next.text === 'false')) {
        const flipped = next.text === 'true' ? 'false' : 'true';
        addCandidate(tok.line, `return ${next.text} -> return ${flipped}`, `${jsCode.slice(0, next.start)}${flipped}${jsCode.slice(next.end)}`);
      } else if (next.type === 'number' && !Number.isNaN(next.value)) {
        const flipped = next.value === 0 ? '1' : '0';
        addCandidate(tok.line, `return ${next.text} -> return ${flipped}`, `${jsCode.slice(0, next.start)}${flipped}${jsCode.slice(next.end)}`);
      } else if (next.type === 'string') {
        const flipped = next.value === '__serika_mutant__' ? '"__serika_alt__"' : '"__serika_mutant__"';
        addCandidate(tok.line, `return ${next.text} -> return ${flipped}`, `${jsCode.slice(0, next.start)}${flipped}${jsCode.slice(next.end)}`);
      } else if (next.type === 'punct' && next.text === '!' && tokens[i + 2]) {
        addCandidate(tok.line, '移除 return 后的逻辑取反 !', `${jsCode.slice(0, next.start)} ${jsCode.slice(next.end)}`);
      } else if (!(next.type === 'ident' && (next.text === 'null' || next.text === 'undefined'))) {
        // Non-primitive return (`return { id }`, `return compute(x)`, `return items`) -> `return null`
        const stmtEnd = findStatementEndIdx(tokens, i, tokens.length);
        const exprEndToken = tokens[stmtEnd]?.text === ';' ? tokens[stmtEnd - 1] : tokens[stmtEnd];
        if (exprEndToken && exprEndToken.end > next.start) {
          const preview = jsCode.slice(next.start, exprEndToken.end).replace(/\s+/g, ' ').slice(0, 32);
          addCandidate(tok.line, `return ${preview} -> return null`, `${jsCode.slice(0, next.start)}null${jsCode.slice(exprEndToken.end)}`);
        }
      }
    }
  }

  // 4. Side-effect statements inside function/control-flow blocks (`await write(...)`, `store.save(...)`)
  for (const [openB, closeB] of findStatementBlocks(tokens)) {
    let idx = openB + 1;
    while (idx < closeB) {
      const stmtFirst = tokens[idx];
      const stmtEnd = findStatementEndIdx(tokens, idx, closeB);
      const nextIdx = stmtEnd + 1;

      if (onChangedLine(stmtFirst.line) && !inLoopBody(idx)) {
        const isAwaitStmt = stmtFirst.type === 'ident' && stmtFirst.text === 'await';
        let isCallStmt = false;
        if (!isAwaitStmt && stmtFirst.type === 'ident' && !['const', 'let', 'var', 'return', 'throw', 'if', 'for', 'while', 'switch', 'try', 'function', 'class', 'super'].includes(stmtFirst.text)) {
          // Check if statement starts with `callee(...)` (not `console.*`)
          let p = idx;
          while (p < stmtEnd && (tokens[p].type === 'ident' || tokens[p].text === '.' || tokens[p].text === '?.')) p += 1;
          if (tokens[p]?.text === '(') {
            const callee = readDottedCallee(tokens, p);
            if (callee && !callee.startsWith('console.') && callee !== 'super') isCallStmt = true;
          }
        }
        if (isAwaitStmt || isCallStmt) {
          const endTok = tokens[stmtEnd];
          if (endTok && endTok.end > stmtFirst.start) {
            const preview = jsCode.slice(stmtFirst.start, endTok.end).replace(/\s+/g, ' ').slice(0, 36);
            addCandidate(stmtFirst.line, `移除副作用语句 ${preview}`, `${jsCode.slice(0, stmtFirst.start)}void 0;${jsCode.slice(endTok.end)}`);
          }
        }
      }
      idx = Math.max(idx + 1, nextIdx);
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

function isSyntaxCrashOutput(output) {
  return /\bSyntaxError:|Transform failed with \d+ error/i.test(output);
}

function runtimeDistTarget(wtDir, relPath) {
  const m = relPath.match(/^(packages\/[^/]+|apps\/cli)\/src\/(.+)\.ts$/);
  if (!m) return null;
  return resolve(wtDir, `${m[1]}/dist/${m[2]}.js`);
}

async function syncWorkingTreeToScratch(srcRoot, wtDir) {
  const modified = (tryGit(srcRoot, ['diff', '--no-renames', '--name-status', 'HEAD']) ?? '').split('\n').filter(Boolean);
  const untracked = (tryGit(srcRoot, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n').filter(Boolean);

  for (const line of modified) {
    const [rawCode, rel] = line.split('\t');
    if (!rawCode || !rel) continue;
    const dst = resolve(wtDir, rel);
    if (rawCode[0] === 'D') {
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

export async function proveTests({ repoRoot = DEFAULT_ROOT, base = '', explicitTests = [] } = {}) {
  const mergeBase = resolveMergeBase(repoRoot, base);
  const { testFiles: detectedTests, prodFiles, deletedProdFiles } = collectChangedPaths(repoRoot, mergeBase);
  const testFiles = explicitTests.length > 0 ? explicitTests : detectedTests;

  if (testFiles.length === 0) {
    if (prodFiles.length > 0 || deletedProdFiles.length > 0) {
      return {
        ok: false,
        reason: 'NO_TESTS_FOR_CHANGES',
        message: `❌ [test:prove] 检测到业务代码改动（${[...prodFiles, ...deletedProdFiles].join(', ')}），但没有任何新增或修改的测试文件可供验真。`,
      };
    }
    return { ok: true, skipped: true, message: 'ℹ️ [test:prove] 当前无业务或测试改动，无需回退验真。' };
  }

  const scratchRoot = await mkdtemp(join(tmpdir(), 'serika-prove-'));
  const wtDir = join(scratchRoot, 'wt');
  const homesRoot = join(scratchRoot, 'homes');
  await mkdir(homesRoot, { recursive: true });
  let runSeq = 0;

  function execCmd(cwd, cmd, args, timeout = TEST_TIMEOUT_MS) {
    runSeq += 1;
    const childEnv = { ...process.env, SERIKA_TEST_HOME: join(homesRoot, `run-${runSeq}`) };
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.SERIKA_TEST_PROTECTED_ROOT;
    delete childEnv.SERIKA_TEST_VIOLATIONS;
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

    const touchesDesktop = [...prodFiles, ...deletedProdFiles, ...testFiles].some(f => f.startsWith('apps/desktop/'));

    const runTargetTests = ({ noBuild }) => {
      if (isMonorepo) {
        const args = ['scripts/test-file.mjs', ...(noBuild ? ['--no-build'] : []), ...testFiles];
        return execCmd(wtDir, process.execPath, args, TEST_TIMEOUT_MS);
      }
      return execCmd(wtDir, process.execPath, ['--test', ...testFiles], TEST_TIMEOUT_MS);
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

    if (prodFiles.length === 0 && deletedProdFiles.length === 0) {
      return {
        ok: true,
        reason: 'TEST_ONLY_GREEN',
        message: `✅ [test:prove] 本次仅包含测试文件变更（${testFiles.join(', ')}），已在隔离环境中验证通过。`,
      };
    }

    // Snapshot current production files & collect changed lines for Stage 3
    const currentProdContents = new Map();
    const allMutationCandidates = [];
    let anyExecutableProdCode = false;

    for (const file of prodFiles) {
      const abs = join(wtDir, file);
      if (!existsSync(abs)) continue;
      const text = await readFile(abs, 'utf8');
      currentProdContents.set(file, text);

      const existedOnBase = tryGit(wtDir, ['cat-file', '-e', `${mergeBase}:${file}`]) !== null;
      let changedLines = null;
      if (existedOnBase) {
        const diff = tryGit(wtDir, ['diff', '--no-renames', '-U0', mergeBase, '--', file]) ?? '';
        changedLines = parseChangedLineNumbers(diff);
      }
      if (hasExecutableRuntimeCode(text, file, changedLines)) anyExecutableProdCode = true;
      allMutationCandidates.push(...generateMutationsForSource(file, text, changedLines));
    }

    // Stage 2: Base Revert Probe (restore both modified/added prodFiles AND deletedProdFiles)
    let baseRevertKilled = false;
    let baseRevertInconclusive = false;

    for (const file of prodFiles) {
      const abs = join(wtDir, file);
      const existedOnBase = tryGit(wtDir, ['cat-file', '-e', `${mergeBase}:${file}`]) !== null;
      if (!existedOnBase) {
        await rm(abs, { force: true });
        const distJs = runtimeDistTarget(wtDir, file);
        if (distJs) await rm(distJs, { force: true });
      } else {
        const rawBase = execFileSync('git', ['show', `${mergeBase}:${file}`], { cwd: wtDir, encoding: 'utf8' });
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, rawBase);
      }
    }
    for (const file of deletedProdFiles) {
      const existedOnBase = tryGit(wtDir, ['cat-file', '-e', `${mergeBase}:${file}`]) !== null;
      if (existedOnBase) {
        const rawBase = execFileSync('git', ['show', `${mergeBase}:${file}`], { cwd: wtDir, encoding: 'utf8' });
        const abs = join(wtDir, file);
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
            `❌ [FAKE_TEST_DETECTED] 回退业务代码（${[...prodFiles, ...deletedProdFiles].join(', ')}）到基准版本后，你的新测试（${testFiles.join(', ')}）依然编译并全部通过！\n` +
            `  原因：该测试并未真实验证本次业务改动（常见于只测了 Mock 替身、恒真条件或原本就通过的旧路径）。\n` +
            `  修复方法：调用真实被测模块，针对本次修改前会失败、修改后才通过的真实输入与边界做精确断言。`,
        };
      }
      if (isMissingSymbolOutput(revertRun.output) || isSyntaxCrashOutput(revertRun.output)) {
        baseRevertInconclusive = true;
      } else {
        baseRevertKilled = true;
      }
    }

    // Restore current production files & re-delete deletedProdFiles, then rebuild runtime dist once
    for (const file of deletedProdFiles) {
      await rm(join(wtDir, file), { force: true });
      const distJs = runtimeDistTarget(wtDir, file);
      if (distJs) await rm(distJs, { force: true });
    }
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

    // Stage 3: Diff-Scoped Code Mutation Probe (pure syntax-checked JS mutants)
    const mutants = selectDiverseMutants(allMutationCandidates, MAX_MUTANTS);
    let testedMutants = 0;
    let killed = 0;
    const survived = [];

    for (const mutant of mutants) {
      const distTarget = isMonorepo ? runtimeDistTarget(wtDir, mutant.file) : null;
      if (distTarget && existsSync(distTarget)) {
        const origDist = await readFile(distTarget, 'utf8');
        await writeFile(distTarget, mutant.mutated);
        try {
          const run = runTargetTests({ noBuild: true });
          if (isSyntaxCrashOutput(run.output)) continue;
          testedMutants += 1;
          if (!run.ok) killed += 1;
          else survived.push(mutant);
        } finally {
          await writeFile(distTarget, origDist);
        }
      } else {
        const abs = join(wtDir, mutant.file);
        const origSrc = currentProdContents.get(mutant.file);
        if (origSrc === undefined) continue;
        await writeFile(abs, mutant.mutated);
        try {
          const run = runTargetTests({ noBuild: true });
          if (isSyntaxCrashOutput(run.output)) continue;
          testedMutants += 1;
          if (!run.ok) killed += 1;
          else survived.push(mutant);
        } finally {
          await writeFile(abs, origSrc);
        }
      }
    }

    if (testedMutants > 0 && killed === 0) {
      const list = survived.map(s => `  - ${s.file}:${s.line} (${s.description})`).join('\n');
      return {
        ok: false,
        reason: 'FAKE_TEST_ALL_MUTANTS_SURVIVED',
        message:
          `❌ [FAKE_TEST_DETECTED] 对本次改动的业务代码施加了 ${testedMutants} 处逻辑破坏（翻转条件 / 篡改返回值 / 移除副作用），新测试居然 100% 照样通过（0/${testedMutants} 被捕获）：\n${list}\n` +
          `  修复方法：测试只导入或调用了函数却没有校验真实结果/副作用；请补充正反分支与落盘结果的精确断言。`,
      };
    }

    if (baseRevertInconclusive) {
      if (mutants.length > 0 && testedMutants === 0 && anyExecutableProdCode && deletedProdFiles.length === 0) {
        return {
          ok: false,
          reason: 'UNPROVEN_NEW_CODE',
          message:
            `❌ [UNPROVEN_TEST] 新增/改签名的业务代码（${prodFiles.join(', ')}）无法通过回退旧版验真，且 ${mutants.length} 个候选变异探针均未能成功执行（0 有效变异），无法证明测试有效。`,
        };
      }
      if (testedMutants > 0 && killed * 2 < testedMutants) {
        const list = survived.map(s => `  - ${s.file}:${s.line} (${s.description})`).join('\n');
        return {
          ok: false,
          reason: 'WEAK_TEST_LOW_MUTATION_SCORE',
          message:
            `❌ [WEAK_TEST_DETECTED] 新增符号无法仅靠回退旧版验真，而在改动行变异测试中仅捕获了 ${killed}/${testedMutants} 处破坏（低于 50%），以下分支完全未被测试覆盖：\n${list}\n` +
            `  修复方法：为上述存活分支补充边界与负例断言。`,
        };
      }
    }

    const summaryParts = [];
    if (baseRevertKilled) summaryParts.push('旧版代码回退已复现失败');
    else if (baseRevertInconclusive) summaryParts.push('基准版本含新增符号/签名变更');
    if (testedMutants > 0) summaryParts.push(`改动逻辑变异捕获 ${killed}/${testedMutants}`);
    else if (baseRevertInconclusive) summaryParts.push('改动为纯类型/声明或无分支导出，已通过隔离编译与单测校验');

    let msg = `✅ [test:prove] 测试真实性验证通过（${summaryParts.join('，')}）。`;
    if (survived.length > 0) {
      msg += `\nℹ️ 提示：仍有 ${survived.length} 处边界分支变异未被触发，可按需补强：\n` +
        survived.map(s => `  - ${s.file}:${s.line} (${s.description})`).join('\n');
    }
    return { ok: true, baseRevertKilled, killed, totalMutants: testedMutants, survived, message: msg };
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

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDottedCallee, splitTopLevelArgs, tokenizeJsCode, tokenizeWithCode } from './js-tokens.mjs';

const DEFAULT_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export const MAX_FILE_LINES = Object.freeze({
  'packages/assistant/src/assistant-controller.ts': 921,
  'packages/assistant/src/app.ts': 1150,
  'apps/desktop/src/renderer/src/App.tsx': 767,
});

// 历史遗留读源码测试冻结上限（只许减、不许增，禁止新增任何新文件）
export const FROZEN_SOURCE_READ_CEILINGS = Object.freeze({
  'apps/desktop/src/main/desktop-frontmost-hint.test.ts': 1,
  'apps/desktop/src/main/steer-bridge.test.ts': 2,
  'apps/desktop/src/renderer/src/automation-schedule.test.ts': 3,
  'apps/desktop/src/renderer/src/backup-panel.test.ts': 1,
  'apps/desktop/src/renderer/src/computer-connection-setting.test.ts': 1,
  'apps/desktop/src/renderer/src/context.test.ts': 1,
  'apps/desktop/src/renderer/src/dreaming-panel.test.ts': 2,
  'apps/desktop/src/renderer/src/formal-memories.test.ts': 1,
  'apps/desktop/src/renderer/src/personal-layout.test.ts': 1,
  'apps/desktop/src/renderer/src/personal/settings.test.ts': 4,
  'apps/desktop/src/renderer/src/personal/tasks.test.ts': 3,
  'apps/desktop/src/renderer/src/personal/today-brief.test.ts': 1,
  'apps/desktop/src/renderer/src/saved-task-notice.test.ts': 2,
  'apps/desktop/src/renderer/src/steer-status.test.ts': 1,
  'apps/desktop/src/renderer/src/task-inbox.test.ts': 3,
  'apps/desktop/src/renderer/src/ui-navigation-copy.test.ts': 8,
});

const PROTECTED_HARNESS_FILES = new Set([
  'scripts/harness-check.mjs',
  'scripts/test-prove.mjs',
  'scripts/test-home.mjs',
  'scripts/test-home-guard.mjs',
  'scripts/test-file.mjs',
  'scripts/js-tokens.mjs',
]);

const FORBIDDEN_CORE_RAW_IMPORTS = /^(@serika\/(?!core\b)|@ai-sdk\/|electron(?:\/|$)|pg(?:\/|$)|postgres(?:\/|$)|better-sqlite3(?:\/|$)|node:sqlite$)/;
const FORBIDDEN_CORE_PROD_RUNTIME_IMPORTS = /^(ai(?:\/|$))/;
const SKIP_DIRS = new Set(['.git', '.worktrees', 'node_modules', 'dist', 'out', 'third-party']);

function countNewlines(text) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return text.length > 0 && text.charCodeAt(text.length - 1) !== 10 ? count + 1 : count;
}

async function walkFiles(root, current = root, out = []) {
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(root, full, out);
    } else if (entry.isFile()) {
      out.push(relative(root, full).split(sep).join('/'));
    }
  }
  return out;
}

function normalizeDeterministicExprKey(argTokens) {
  if (!argTokens || argTokens.length === 0) return null;
  // Exclude expressions containing calls, assignments, increments, await/yield/new, or NaN
  for (const t of argTokens) {
    if (t.type === 'punct' && (t.text === '(' || t.text === '++' || t.text === '--' || t.text === '=' || t.text === '+=' || t.text === '-=')) {
      return null;
    }
    if (t.type === 'ident' && (t.text === 'await' || t.text === 'yield' || t.text === 'new' || t.text === 'NaN')) {
      return null;
    }
  }
  return argTokens.map(t => `${t.type}:${t.type === 'string' || t.type === 'number' ? t.value : t.text}`).join('|');
}

function isConstantTruthyTokens(argTokens) {
  if (!argTokens || argTokens.length === 0) return false;
  if (argTokens.length === 1) {
    const t = argTokens[0];
    if (t.type === 'ident' && t.text === 'true') return true;
    if (t.type === 'number' && t.value !== 0 && !Number.isNaN(t.value)) return true;
    if ((t.type === 'string' || (t.type === 'template' && t.complete && t.isHead)) && t.value.length > 0) return true;
  }
  const first = argTokens[0];
  const last = argTokens[argTokens.length - 1];
  if (first.type === 'punct' && (first.text === '{' || first.text === '[') && argTokens.length === 2 && (last.text === '}' || last.text === ']')) {
    return true;
  }
  return false;
}

function sliceText(code, argTokens) {
  if (!argTokens || argTokens.length === 0) return '';
  return code.slice(argTokens[0].start, argTokens[argTokens.length - 1].end);
}

function isAllowedSkipConditionText(exprText, relPath = '') {
  if (exprText.includes('process.platform') || /process\.env\.SERIKA_REAL_[A-Z0-9_]+/.test(exprText)) {
    return true;
  }
  if (relPath.endsWith('-acceptance.test.ts')) {
    return /process\.env\.RUNLOOM_[A-Z0-9_]+|\bmodel(?:Name)?\s*!==/.test(exprText);
  }
  return false;
}

function parseObjectOptionsProperties(argTokens, code) {
  if (!argTokens || argTokens.length < 2) return [];
  const first = argTokens[0];
  if (first.type !== 'punct' || first.text !== '{') return [];
  const props = [];
  let i = 1;
  const end = argTokens.length - 1;
  while (i < end) {
    const keyTok = argTokens[i];
    if (keyTok.type === 'ident' || keyTok.type === 'string') {
      const key = keyTok.value;
      const line = keyTok.line;
      if (argTokens[i + 1]?.type === 'punct' && argTokens[i + 1].text === ':') {
        let j = i + 2;
        const valStart = j;
        while (j < end) {
          const cur = argTokens[j];
          if (cur.type === 'punct' && (cur.text === '(' || cur.text === '{' || cur.text === '[')) {
            let depth = 1;
            j += 1;
            while (j < end && depth > 0) {
              if (argTokens[j].type === 'punct') {
                if (argTokens[j].text === '(' || argTokens[j].text === '{' || argTokens[j].text === '[') depth += 1;
                else if (argTokens[j].text === ')' || argTokens[j].text === '}' || argTokens[j].text === ']') depth -= 1;
              }
              j += 1;
            }
            continue;
          }
          if (cur.type === 'punct' && cur.text === ',') break;
          j += 1;
        }
        const valTokens = argTokens.slice(valStart, j);
        props.push({ key, line, valueText: sliceText(code, valTokens) });
        i = j + 1;
        continue;
      }
      if (!argTokens[i + 1] || (argTokens[i + 1].type === 'punct' && (argTokens[i + 1].text === ',' || argTokens[i + 1].text === '}'))) {
        props.push({ key, line, valueText: key });
        i += 2;
        continue;
      }
    }
    i += 1;
  }
  return props;
}

function collectLocalFunctions(tokens) {
  const fnDefs = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'ident' && t.text === 'function' && tokens[i + 1]?.type === 'ident') {
      const name = tokens[i + 1].text;
      const p = i + 2;
      if (tokens[p]?.text === '(' && tokens[p].match !== undefined) {
        const bodyOpen = tokens[p].match + 1;
        if (tokens[bodyOpen]?.text === '{' && tokens[bodyOpen].match !== undefined) {
          fnDefs.push({ name, paramStart: p + 1, paramEnd: tokens[p].match - 1, bodyStart: bodyOpen, bodyEnd: tokens[bodyOpen].match });
        }
      }
    } else if (t.type === 'ident' && tokens[i + 1]?.text === '=') {
      const name = t.text;
      let p = i + 2;
      if (tokens[p]?.text === 'async') p += 1;
      let paramStart = -1;
      let paramEnd = -1;
      if (tokens[p]?.text === '(' && tokens[p].match !== undefined) {
        paramStart = p + 1;
        paramEnd = tokens[p].match - 1;
        p = tokens[p].match + 1;
      } else if (tokens[p]?.type === 'ident') {
        paramStart = p;
        paramEnd = p;
        p += 1;
      }
      if (tokens[p]?.text === '=>') {
        const bodyStart = p + 1;
        if (tokens[bodyStart]?.text === '{' && tokens[bodyStart].match !== undefined) {
          fnDefs.push({ name, paramStart, paramEnd, bodyStart, bodyEnd: tokens[bodyStart].match });
        } else {
          let end = bodyStart;
          while (end < tokens.length && tokens[end].text !== ';' && tokens[end].text !== ',') {
            if (tokens[end].type === 'punct' && (tokens[end].text === '(' || tokens[end].text === '{' || tokens[end].text === '[') && tokens[end].match !== undefined) {
              end = tokens[end].match + 1;
              continue;
            }
            end += 1;
          }
          fnDefs.push({ name, paramStart, paramEnd, bodyStart, bodyEnd: end - 1 });
        }
      }
    }
  }
  return fnDefs;
}

function collectSourceReaderSymbols(tokens, fnDefs) {
  const directSourceReaders = new Set(['readAppSource']);
  const pathBasedReaders = new Set(['readFile', 'readFileSync']);

  // 1. Track import aliases (`import { readAppSource as load, readFile as rf }`)
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i].text === 'import' && tokens[i + 1]?.text === '{' && tokens[i + 1].match !== undefined) {
      const closeB = tokens[i + 1].match;
      for (let k = i + 2; k < closeB; k += 1) {
        if (tokens[k].type !== 'ident') continue;
        const orig = tokens[k].text;
        let local = orig;
        if (tokens[k + 1]?.type === 'ident' && tokens[k + 1].text === 'as' && tokens[k + 2]?.type === 'ident') {
          local = tokens[k + 2].text;
          k += 2;
        }
        if (orig === 'readAppSource') directSourceReaders.add(local);
        else if (orig === 'readFile' || orig === 'readFileSync') pathBasedReaders.add(local);
      }
    }
  }

  // Track variable aliases `const rf = fs.readFile` / `const load = readAppSource`
  for (let i = 0; i + 2 < tokens.length; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i + 1].text === '=') {
      const lhs = tokens[i].text;
      let rhsEnd = i + 2;
      const parts = [];
      while (rhsEnd < tokens.length && (tokens[rhsEnd].type === 'ident' || tokens[rhsEnd].text === '.')) {
        if (tokens[rhsEnd].type === 'ident') parts.push(tokens[rhsEnd].text);
        rhsEnd += 1;
      }
      const tail = parts[parts.length - 1];
      if (parts.length > 0 && (tokens[rhsEnd]?.text === ';' || tokens[rhsEnd]?.text === ',')) {
        if (directSourceReaders.has(tail)) directSourceReaders.add(lhs);
        if (pathBasedReaders.has(tail)) pathBasedReaders.add(lhs);
      }
    }
  }

  // 2. Track local wrapper helpers (e.g. `const source = path => readFile(new URL(path, ...))`)
  // Note: the wrapper definition itself does NOT contain `.ts`/`.tsx`; its call sites pass `"./foo.tsx"`!
  for (let hop = 0; hop < 2; hop += 1) {
    for (const fn of fnDefs) {
      const paramNames = new Set();
      for (let p = fn.paramStart; p >= 0 && p <= fn.paramEnd && p < tokens.length; p += 1) {
        if (tokens[p].type === 'ident') paramNames.add(tokens[p].text);
      }
      for (let k = fn.bodyStart; k <= fn.bodyEnd && k < tokens.length; k += 1) {
        if (tokens[k].type !== 'punct' || tokens[k].text !== '(' || tokens[k].match === undefined) continue;
        const callee = readDottedCallee(tokens, k);
        const tail = callee.split('.').pop() ?? '';
        const args = splitTopLevelArgs(tokens, k, tokens[k].match);
        if (directSourceReaders.has(callee) || directSourceReaders.has(tail)) {
          directSourceReaders.add(fn.name);
        } else if ((pathBasedReaders.has(callee) || pathBasedReaders.has(tail)) && args[0]) {
          const argHasTsLiteral = args[0].some(t => (t.type === 'string' || t.type === 'template') && /\.(?:ts|tsx|mts|cts)$/.test(t.value.trim()));
          const argUsesParam = args[0].some(t => t.type === 'ident' && paramNames.has(t.text));
          if (argHasTsLiteral) {
            // Hardcoded `.ts`/`.tsx` inside helper: helper itself will already be counted once at its inner readFile,
            // AND any additional calls beyond 1 mean helper is a direct source reader
            directSourceReaders.add(fn.name);
          } else if (argUsesParam) {
            pathBasedReaders.add(fn.name);
          }
        }
      }
    }
  }

  return { directSourceReaders, pathBasedReaders };
}

function isAssertionCallee(callee, asserters) {
  if (!callee) return false;
  const parts = callee.split('.');
  if (asserters.has(callee) || asserters.has(parts[0])) return true;
  // Recognize Node `node:test` context assertions: `t.assert.equal(...)`, `ctx.assert.ok(...)`
  if (parts.length >= 2 && parts[1] === 'assert') return true;
  return false;
}

function collectAssertionHelpersFromTokens(tokens, fnDefs) {
  const asserters = new Set(['assert', 'expect']);

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'ident' && t.text === 'import' && tokens[i + 1]?.text === '{' && tokens[i + 1].match !== undefined) {
      const closeBrace = tokens[i + 1].match;
      for (let k = i + 2; k < closeBrace; k += 1) {
        if (tokens[k].type === 'ident' && /^(?:assert|expect|verify)/i.test(tokens[k].text)) {
          let local = tokens[k].text;
          if (tokens[k + 1]?.text === 'as' && tokens[k + 2]?.type === 'ident') local = tokens[k + 2].text;
          asserters.add(local);
        }
      }
    }
  }

  function rangeHasAssertion(startIdx, endIdx) {
    for (let k = startIdx; k <= endIdx && k < tokens.length; k += 1) {
      if (tokens[k].type === 'punct' && tokens[k].text === '(') {
        const callee = readDottedCallee(tokens, k);
        if (isAssertionCallee(callee, asserters)) return true;
      }
    }
    return false;
  }

  for (let hop = 0; hop < 2; hop += 1) {
    for (const fn of fnDefs) {
      if (rangeHasAssertion(fn.bodyStart, fn.bodyEnd)) asserters.add(fn.name);
    }
  }

  return rangeHasAssertion;
}

function callbackBodyTokenRange(callbackTokens, allTokens) {
  if (!callbackTokens || callbackTokens.length === 0) return null;
  for (let i = 0; i < callbackTokens.length; i += 1) {
    const t = callbackTokens[i];
    if (t.type === 'punct' && t.text === '(' && t.match !== undefined) {
      const jump = allTokens.indexOf(t);
      if (jump !== -1 && t.match - jump > 0) {
        i += t.match - jump;
        continue;
      }
    }
    if (t.type === 'punct' && t.text === '=>') {
      const after = callbackTokens[i + 1];
      if (!after) return null;
      const startGlobal = allTokens.indexOf(after);
      const endGlobal = allTokens.indexOf(callbackTokens[callbackTokens.length - 1]);
      if (startGlobal !== -1 && endGlobal !== -1) return [startGlobal, endGlobal];
    }
    if (t.type === 'ident' && t.text === 'function') {
      const last = callbackTokens[callbackTokens.length - 1];
      const startGlobal = allTokens.indexOf(t) + 1;
      const endGlobal = allTokens.indexOf(last);
      if (startGlobal > 0 && endGlobal >= startGlobal) return [startGlobal, endGlobal];
    }
  }
  return null;
}

function analyzeTestTokens(relPath, rawContent, { enforceNonEmptyTests }) {
  const errors = [];
  const { code, tokens } = tokenizeWithCode(rawContent, relPath);
  const isBoundaryTest = relPath.endsWith('/package-boundary.test.ts') || relPath === 'scripts/harness.test.mjs';
  const fnDefs = collectLocalFunctions(tokens);
  const { directSourceReaders, pathBasedReaders } = collectSourceReaderSymbols(tokens, fnDefs);
  let sourceReadCount = 0;
  const rangeHasAssertion = enforceNonEmptyTests ? collectAssertionHelpersFromTokens(tokens, fnDefs) : null;

  const allowedSkipRanges = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i].text === 'if' && tokens[i + 1]?.text === '(' && tokens[i + 1].match !== undefined) {
      const openP = i + 1;
      const closeP = tokens[openP].match;
      const condText = code.slice(tokens[openP].start, tokens[closeP].end);
      if (isAllowedSkipConditionText(condText, relPath)) {
        const afterCond = closeP + 1;
        if (tokens[afterCond]?.text === '{' && tokens[afterCond].match !== undefined) {
          allowedSkipRanges.push([afterCond, tokens[afterCond].match]);
        } else {
          let stmtEnd = afterCond;
          while (stmtEnd < tokens.length && tokens[stmtEnd].text !== ';') stmtEnd += 1;
          allowedSkipRanges.push([afterCond, stmtEnd]);
        }
      }
    }
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'punct' || tok.text !== '(' || tok.match === undefined) continue;
    const closeParen = tok.match;
    const callee = readDottedCallee(tokens, i);
    const tail = callee.split('.').pop() ?? '';
    const args = splitTopLevelArgs(tokens, i, closeParen);

    // 1. Source-read detection (direct, aliased, and wrapper-helper calls)
    if (!isBoundaryTest && callee) {
      if (directSourceReaders.has(callee) || (callee.includes('.') && tail === 'readAppSource')) {
        sourceReadCount += 1;
      } else if (
        (pathBasedReaders.has(callee) || (callee.includes('.') && (tail === 'readFile' || tail === 'readFileSync'))) &&
        args[0] &&
        args[0].some(t => (t.type === 'string' || t.type === 'template') && /\.(?:ts|tsx|mts|cts)$/.test(t.value.trim()))
      ) {
        sourceReadCount += 1;
      }
    }

    // 2. Skip / only / todo bans
    if (/^(?:it|test|describe)\.(?:only|todo)$/.test(callee)) {
      errors.push(`${relPath}:${tok.line} 禁止提交 ${callee}(...)。\n  修复方法：移除 .only / .todo，确保全部真实用例在门禁中运行。`);
    } else if (/^(?:it|test|describe)\.skip$/.test(callee)) {
      errors.push(`${relPath}:${tok.line} 禁止无条件跳过测试 ${callee}(...)。\n  修复方法：修复被测代码使测试通过；若属平台专属用例，请使用 { skip: process.platform !== "darwin" }。`);
    } else if (/^[a-zA-Z_$][\w$]*\.skip$/.test(callee)) {
      const insideAllowed = allowedSkipRanges.some(([s, e]) => i >= s && i <= e);
      if (!insideAllowed) {
        errors.push(`${relPath}:${tok.line} 禁止无条件调用 ${callee}() 跳过测试。\n  修复方法：仅允许在 process.platform 或 SERIKA_REAL_* 条件分支内按环境跳过。`);
      }
    }

    if (callee === 'it' || callee === 'test' || callee === 'describe') {
      for (const arg of args) {
        for (const prop of parseObjectOptionsProperties(arg, code)) {
          if (prop.key === 'only' || prop.key === 'todo') {
            errors.push(`${relPath}:${prop.line} 禁止在测试配置中使用 { ${prop.key} }。\n  修复方法：移除 ${prop.key} 选项后运行完整测试。`);
          } else if (prop.key === 'skip' && !isAllowedSkipConditionText(prop.valueText, relPath)) {
            errors.push(`${relPath}:${prop.line} 禁止固定跳过测试 { skip: ${prop.valueText} }。\n  修复方法：删除 skip 并跑通真实断言；仅允许 process.platform 或 process.env.SERIKA_REAL_* 环境条件跳过。`);
          }
        }
      }

      if (rangeHasAssertion && (callee === 'it' || callee === 'test') && args.length >= 2) {
        const bodyRange = callbackBodyTokenRange(args[args.length - 1], tokens);
        if (bodyRange && !rangeHasAssertion(bodyRange[0], bodyRange[1])) {
          const title = sliceText(code, args[0]) || '<anonymous>';
          errors.push(
            `${relPath}:${tok.line} 空壳测试 ${callee}(${title}) 未包含任何有效断言（assert / t.assert / expect）。\n` +
            `  修复方法：不要只调用函数看“没抛错”，必须断言返回值、可观测状态变更或落盘文件内容（参考 packages/core/src/jsonl-store.test.ts）。`,
          );
        }
      }
    }

    // 4. Constant tautology & identical-expression assertions (`assert.ok(true)`, `assert.equal(x, x)`, `expect(x).toBe(x)`)
    const isOkCall = callee === 'assert' || callee === 'assert.ok' || /^[a-zA-Z_$][\w$]*\.assert(?:\.ok)?$/.test(callee);
    if (isOkCall && isConstantTruthyTokens(args[0])) {
      errors.push(
        `${relPath}:${tok.line} 禁止恒真假断言 ${callee}(${sliceText(code, args[0])})。\n` +
        `  修复方法：直接用 assert.equal / assert.deepEqual / assert.rejects 锁定被测代码产出的真实值或副作用。`,
      );
    }
    const isEqualCall = /^(?:[a-zA-Z_$][\w$]*\.)?assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)$/.test(callee);
    if (isEqualCall && args.length >= 2) {
      const left = normalizeDeterministicExprKey(args[0]);
      const right = normalizeDeterministicExprKey(args[1]);
      if (left !== null && left === right) {
        errors.push(
          `${relPath}:${tok.line} 禁止左右两侧为相同表达式/常量的假断言 ${callee}(${sliceText(code, args[0])}, ${sliceText(code, args[1])})。\n` +
          `  修复方法：左侧传入被测模块的真实输出或磁盘读取结果，右侧写期望值。`,
        );
      }
    }
    if (
      i >= 3 &&
      tokens[i - 1].type === 'ident' &&
      (tokens[i - 1].text === 'toBe' || tokens[i - 1].text === 'toEqual' || tokens[i - 1].text === 'toStrictEqual') &&
      tokens[i - 2].type === 'punct' &&
      tokens[i - 2].text === '.' &&
      tokens[i - 3]?.type === 'punct' &&
      tokens[i - 3].text === ')' &&
      tokens[i - 3].match !== undefined
    ) {
      const expectOpen = tokens[i - 3].match;
      if (readDottedCallee(tokens, expectOpen) === 'expect') {
        const expectArgs = splitTopLevelArgs(tokens, expectOpen, i - 3);
        const left = normalizeDeterministicExprKey(expectArgs[0]);
        const right = normalizeDeterministicExprKey(args[0]);
        if (left !== null && left === right) {
          errors.push(`${relPath}:${tok.line} 禁止恒真假断言 expect(${sliceText(code, expectArgs[0])}).${tokens[i - 1].text}(${sliceText(code, args[0])})。`);
        }
      }
    }
  }

  if (!isBoundaryTest && sourceReadCount > 0) {
    const ceiling = FROZEN_SOURCE_READ_CEILINGS[relPath] ?? 0;
    if (sourceReadCount > ceiling) {
      errors.push(
        `${relPath} 检测到 ${sourceReadCount} 处读取 .ts/.tsx 源码做字符串匹配的假测试（允许历史冻结上限：${ceiling}）。\n` +
        `  修复方法：① 桌面前端交互分支请抽为纯 TS 状态函数直接测输入输出（参考 apps/desktop/src/renderer/src/conversation.test.ts）；\n` +
        `           ② 运行时与存储请喂入真实/破坏输入并核对落盘 JSON/JSONL（参考 packages/core/src/jsonl-store.test.ts）；\n` +
        `           ③ 跨进程 UI 闭环请使用 apps/desktop/scripts/task-surface-smoke.mjs。`,
      );
    }
  }

  return errors;
}

function collectModuleSpecifiers(tokens) {
  const specs = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'ident' && t.text === 'from' && tokens[i + 1]?.type === 'string') {
      specs.push(tokens[i + 1]);
    } else if (t.type === 'ident' && (t.text === 'import' || t.text === 'require')) {
      const next = tokens[i + 1];
      const strTok = next?.type === 'string'
        ? next
        : (next?.text === '(' && tokens[i + 2]?.type === 'string' ? tokens[i + 2] : null);
      if (strTok) specs.push(strTok);
    }
  }
  return specs;
}

function checkCoreImports(root, relPath, rawContent) {
  const errors = [];
  const coreRoot = resolve(root, 'packages/core');
  const fileDir = dirname(resolve(root, relPath));
  const isTestFile = /\.test\.ts$/.test(relPath);

  // 1. Check raw tokens (catches even `import type` from forbidden layers + relative escapes outside packages/core)
  const rawTokens = tokenizeJsCode(rawContent);
  for (const spec of collectModuleSpecifiers(rawTokens)) {
    if (spec.value.startsWith('.')) {
      const target = resolve(fileDir, spec.value);
      const relToCore = relative(coreRoot, target).split(sep).join('/');
      if (relToCore.startsWith('../') || relToCore === '..') {
        errors.push(
          `${relPath}:${spec.line} packages/core 禁止通过相对路径 "${spec.value}" 跨包引用外部目录。\n` +
          `  修复方法：core 层位于依赖最底层，不得引用其他工作区包源码。`,
        );
      }
      continue;
    }
    if (FORBIDDEN_CORE_RAW_IMPORTS.test(spec.value)) {
      errors.push(
        `${relPath}:${spec.line} packages/core 违规导入 "${spec.value}"。\n` +
        `  修复方法：保持单向依赖 apps/desktop | apps/cli -> packages/assistant -> packages/ai-sdk-adapter -> packages/core；core 层不得依赖 AI SDK adapter、assistant、Electron 或数据库。`,
      );
    }
  }

  // 2. On production core files, inspect transpiled JS tokens (where `import type` is erased) to block runtime value imports from `ai`
  if (!isTestFile) {
    const { tokens: runtimeTokens, transpiled } = tokenizeWithCode(rawContent, relPath);
    if (transpiled) {
      for (const spec of collectModuleSpecifiers(runtimeTokens)) {
        if (FORBIDDEN_CORE_PROD_RUNTIME_IMPORTS.test(spec.value)) {
          errors.push(
            `${relPath}:${spec.line} packages/core 生产代码禁止导入 "${spec.value}" 的运行时值（仅允许 import type 引用消息类型）。\n` +
            `  修复方法：将 AI SDK 运行时执行逻辑放入 packages/ai-sdk-adapter。`,
          );
        }
      }
    }
  }

  return errors;
}

function tryGit(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function resolveMergeBase(root, requestedBase) {
  const candidates = requestedBase ? [requestedBase] : ['origin/main', 'main'];
  for (const ref of candidates) {
    if (tryGit(root, ['rev-parse', '--verify', `${ref}^{commit}`])) {
      const mb = tryGit(root, ['merge-base', ref, 'HEAD']);
      if (mb) return mb;
    }
  }
  return null;
}

function parseFrozenNumbersFromScript(text, exportName) {
  const re = new RegExp(`export const ${exportName}\\s*=\\s*Object\\.freeze\\(\\{([\\s\\S]*?)\\}\\);`);
  const match = text.match(re);
  if (!match) return null;
  const map = new Map();
  for (const entry of match[1].matchAll(/['"]([^'"]+)['"]\s*:\s*(\d+)/g)) {
    map.set(entry[1], Number(entry[2]));
  }
  return map;
}

function stripFrozenTables(scriptText) {
  return scriptText
    .replace(/export const MAX_FILE_LINES\s*=\s*Object\.freeze\(\{[\s\S]*?\}\);/, 'export const MAX_FILE_LINES = Object.freeze({});')
    .replace(/export const FROZEN_SOURCE_READ_CEILINGS\s*=\s*Object\.freeze\(\{[\s\S]*?\}\);/, 'export const FROZEN_SOURCE_READ_CEILINGS = Object.freeze({});');
}

function hasCommitTagSinceBase(root, mergeBase, tag) {
  const log = tryGit(root, ['log', '--format=%B', `${mergeBase}..HEAD`]) ?? '';
  return log.includes(tag);
}

function auditGitChanges(root, mergeBase, env) {
  const errors = [];
  const warnings = [];
  const touchedTests = new Set();

  if (!mergeBase) return { errors, warnings, touchedTests };

  // Compare mergeBase directly against current working tree with --no-renames so `git mv` surfaces as D(old) + A(new)
  // and reverted commits in working tree are not falsely flagged
  const workingStatuses = (tryGit(root, ['diff', '--no-renames', '--name-status', mergeBase]) ?? '').split('\n').filter(Boolean);
  const untracked = (tryGit(root, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n').filter(Boolean);

  const statusByFile = new Map();
  for (const line of workingStatuses) {
    const [rawCode, file] = line.split('\t');
    if (rawCode && file) statusByFile.set(file, rawCode[0]);
  }
  for (const file of untracked) {
    if (!statusByFile.has(file)) statusByFile.set(file, 'A');
  }

  for (const [file, code] of statusByFile.entries()) {
    if (/\.test\.(?:ts|tsx|js|mjs)$/.test(file) && code !== 'D') {
      touchedTests.add(file);
    }
  }

  const ratchetOverrideSource = env.SERIKA_ALLOW_HARNESS_RATCHET === '1'
    ? 'SERIKA_ALLOW_HARNESS_RATCHET=1'
    : (hasCommitTagSinceBase(root, mergeBase, '[allow-harness-ratchet]') ? '[allow-harness-ratchet]' : '');
  const editOverrideSource = env.SERIKA_ALLOW_HARNESS_EDIT === '1'
    ? 'SERIKA_ALLOW_HARNESS_EDIT=1'
    : (hasCommitTagSinceBase(root, mergeBase, '[allow-harness-edit]') ? '[allow-harness-edit]' : '');
  const testDeleteOverrideSource = env.SERIKA_ALLOW_TEST_DELETE === '1'
    ? 'SERIKA_ALLOW_TEST_DELETE=1'
    : (hasCommitTagSinceBase(root, mergeBase, '[allow-test-delete]') ? '[allow-test-delete]' : '');

  // 1. Monotonic ratchet + CI-compatible harness protection (active once harness-check.mjs exists on base)
  const baseHarnessText = tryGit(root, ['show', `${mergeBase}:scripts/harness-check.mjs`]);
  const diskHarnessPath = resolve(root, 'scripts/harness-check.mjs');
  const curHarnessText = existsSync(diskHarnessPath) ? readFileSync(diskHarnessPath, 'utf8') : null;
  if (baseHarnessText !== null && curHarnessText === null) {
    if (!editOverrideSource) {
      errors.push(
        '🚨 [HARNESS_TAMPER_LOCK] 检测到门禁脚本 scripts/harness-check.mjs 被删除或移走。\n' +
        '  修复方法：恢复 scripts/harness-check.mjs；严禁通过删除门禁脚本绕过检查。',
      );
    } else {
      warnings.push(
        `⚠️ [HARNESS_OVERRIDE_AUDIT] 门禁脚本 scripts/harness-check.mjs 删除已通过 ${editOverrideSource} 豁免，审阅 PR 时请确认已获用户明确授权。`,
      );
    }
  } else if (baseHarnessText !== null && curHarnessText !== null) {
    const baseLines = parseFrozenNumbersFromScript(baseHarnessText, 'MAX_FILE_LINES');
    const curLines = parseFrozenNumbersFromScript(curHarnessText, 'MAX_FILE_LINES');
    const baseCeilings = parseFrozenNumbersFromScript(baseHarnessText, 'FROZEN_SOURCE_READ_CEILINGS');
    const curCeilings = parseFrozenNumbersFromScript(curHarnessText, 'FROZEN_SOURCE_READ_CEILINGS');

    // 1a. Always enforce monotonic ratchet (lowering ceilings is ALWAYS allowed; raising or deleting active file caps is blocked)
    const ratchetViolations = [];
    if (baseLines && !curLines) {
      ratchetViolations.push('🚨 [HARNESS_TAMPER_LOCK] MAX_FILE_LINES 冻结表结构被破坏或移除。');
    } else if (baseLines && curLines) {
      for (const [file, prev] of baseLines.entries()) {
        const cur = curLines.get(file);
        if (cur === undefined) {
          if (existsSync(resolve(root, file))) {
            ratchetViolations.push(
              `🚨 [HARNESS_TAMPER_LOCK] ${file} 仍存在于仓库中，禁止从 MAX_FILE_LINES 中删除其行数上限（原上限 ${prev} 行）。`,
            );
          }
        } else if (cur > prev) {
          ratchetViolations.push(
            `🚨 [HARNESS_TAMPER_LOCK] ${file} 的行数上限被从 ${prev} 调高至 ${cur}（单向棘轮只许降不许涨）。`,
          );
        }
      }
    }
    if (baseCeilings && !curCeilings) {
      ratchetViolations.push('🚨 [HARNESS_TAMPER_LOCK] FROZEN_SOURCE_READ_CEILINGS 冻结表结构被破坏或移除。');
    } else if (baseCeilings && curCeilings) {
      for (const [file, limit] of curCeilings.entries()) {
        const prev = baseCeilings.get(file) ?? 0;
        if (limit > prev) {
          ratchetViolations.push(
            `🚨 [HARNESS_TAMPER_LOCK] ${file} 的源码正则冻结上限被从 ${prev} 调高至 ${limit}（只许减不许增）。`,
          );
        }
      }
    }

    if (ratchetViolations.length > 0) {
      if (!ratchetOverrideSource) {
        errors.push(...ratchetViolations);
      } else {
        warnings.push(
          `⚠️ [HARNESS_OVERRIDE_AUDIT] 棘轮上限放宽（${ratchetViolations.length} 处）已通过 ${ratchetOverrideSource} 豁免，审阅 PR 时请确认已获用户明确授权。`,
        );
      }
    }

    // 1b. Check logic edits to protected harness files (debt-paydown edits that ONLY shrink frozen tables in harness-check.mjs pass automatically!)
    const touchedHarness = [];
    for (const file of statusByFile.keys()) {
      if (!PROTECTED_HARNESS_FILES.has(file)) continue;
      if (
        file === 'scripts/harness-check.mjs' &&
        curLines &&
        curCeilings &&
        stripFrozenTables(curHarnessText) === stripFrozenTables(baseHarnessText)
      ) {
        continue; // Pure table reduction (ratchet check above already blocked any increase or active-file cap removal!)
      }
      touchedHarness.push(file);
    }
    if (touchedHarness.length > 0) {
      if (!editOverrideSource) {
        errors.push(
          `🚨 [HARNESS_TAMPER_LOCK] 检测到门禁/隔离裁判脚本逻辑被修改：${touchedHarness.join(', ')}\n` +
          `  修复方法：Agent 严禁自行修改裁判脚本绕过检查（注：单纯调低冻结上限/行数水位可直接通过）。若确属用户授权的 Harness 维护，请在提交信息中注明 [allow-harness-edit]（本地调试可设 SERIKA_ALLOW_HARNESS_EDIT=1）。`,
        );
      } else {
        warnings.push(
          `⚠️ [HARNESS_OVERRIDE_AUDIT] 门禁脚本修改（${touchedHarness.join(', ')}）已通过 ${editOverrideSource} 豁免，审阅 PR 时请确认已获用户明确授权。`,
        );
      }
    }
  }

  // 2. Existing test file deletion block & assertion modification audit
  for (const [file, code] of statusByFile.entries()) {
    if (!/\.test\.(?:ts|tsx|js|mjs)$/.test(file)) continue;
    const existedOnBase = tryGit(root, ['cat-file', '-e', `${mergeBase}:${file}`]) !== null;
    if (!existedOnBase) continue;

    if (code === 'D') {
      if (!testDeleteOverrideSource) {
        errors.push(
          `${file} 禁止直接删除或移走已有测试文件凑绿。\n` +
          `  修复方法：恢复该测试文件并修复代码；若确因删除产品功能需同步删测试，请先获用户确认并在提交信息标注 [allow-test-delete]（或本地设 SERIKA_ALLOW_TEST_DELETE=1），同时在 PR 说明逐条列出。`,
        );
      } else {
        warnings.push(
          `⚠️ [HARNESS_OVERRIDE_AUDIT] 已有测试文件删除（${file}）已通过 ${testDeleteOverrideSource} 豁免，审阅 PR 时请确认已获用户明确授权并在 PR 说明逐条列出。`,
        );
      }
      continue;
    }

    const diff = tryGit(root, ['diff', '--no-renames', '-U0', mergeBase, '--', file]) ?? '';
    const removedAssertions = diff
      .split('\n')
      .filter(l => l.startsWith('-') && !l.startsWith('---') && /\b(?:assert\b|expect\s*\(|it\s*\(|test\s*\()/.test(l));
    if (removedAssertions.length > 0) {
      warnings.push(
        `⚠️ [TEST_DIFF_AUDIT] 已有测试文件 ${file} 有 ${removedAssertions.length} 行旧断言或用例声明被删改（审阅 PR 时请确认未靠改断言凑绿）。`,
      );
    }
  }

  return { errors, warnings, touchedTests };
}

export async function runHarnessCheck({ root = DEFAULT_ROOT, base = '', env = process.env } = {}) {
  const errors = [];
  const mergeBase = resolveMergeBase(root, base);
  const { errors: diffErrors, warnings, touchedTests } = auditGitChanges(root, mergeBase, env);
  errors.push(...diffErrors);

  for (const [relPath, maxLines] of Object.entries(MAX_FILE_LINES)) {
    const absPath = resolve(root, relPath);
    if (!existsSync(absPath)) continue;
    const text = await readFile(absPath, 'utf8');
    const lines = countNewlines(text);
    if (lines > maxLines) {
      errors.push(
        `${relPath} 当前 ${lines} 行，超出上限 ${maxLines} 行（只许降不许涨）。\n` +
        `  修复方法：禁止往大文件继续堆逻辑；请将新功能拆入独立职责模块（如 packages/assistant/src/modules/* 或 apps/desktop/src/renderer/src/app/*）。`,
      );
    }
  }

  const allFiles = await walkFiles(root);
  for (const relPath of allFiles) {
    if (relPath.startsWith('packages/core/src/') && relPath.endsWith('.ts')) {
      const content = await readFile(resolve(root, relPath), 'utf8');
      errors.push(...checkCoreImports(root, relPath, content));
    }
    if (/\.test\.(?:ts|tsx|js|mjs)$/.test(relPath)) {
      const content = await readFile(resolve(root, relPath), 'utf8');
      const enforceNonEmptyTests = mergeBase ? touchedTests.has(relPath) : true;
      errors.push(...analyzeTestTokens(relPath, content, { enforceNonEmptyTests }));
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  let base = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root' && argv[i + 1]) {
      root = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--base' && argv[i + 1]) {
      base = argv[i + 1];
      i += 1;
    }
  }
  return { root, base };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { root, base } = parseArgs(process.argv.slice(2));
  const result = await runHarnessCheck({ root, base });
  for (const warning of result.warnings) console.warn(warning);
  if (!result.ok) {
    console.error(`\n❌ [harness:check] 发现 ${result.errors.length} 项违规：\n`);
    for (const err of result.errors) console.error(`- ${err}\n`);
    process.exitCode = 1;
  } else {
    console.log('✅ [harness:check] 大文件水位、架构边界与反糊弄测试门禁全部通过。');
  }
}

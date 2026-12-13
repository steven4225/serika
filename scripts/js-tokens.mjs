import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

let cachedEsbuild = null;
function loadEsbuild() {
  if (cachedEsbuild) return cachedEsbuild;
  const desktopReq = createRequire(resolve(REPO_ROOT, 'apps/desktop/package.json'));
  const tsxPkgPath = realpathSync(desktopReq.resolve('tsx/package.json'));
  cachedEsbuild = createRequire(tsxPkgPath)('esbuild');
  return cachedEsbuild;
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE64_CHARS.length; i += 1) {
  BASE64_MAP[BASE64_CHARS.charCodeAt(i)] = i;
}

function decodeVlqSegment(mappings, pos) {
  const values = [];
  let shift = 0;
  let value = 0;
  let i = pos;
  while (i < mappings.length) {
    const code = mappings.charCodeAt(i);
    if (code === 44 || code === 59) break; // ',' or ';'
    const digit = code < 128 ? BASE64_MAP[code] : -1;
    if (digit < 0) break;
    i += 1;
    const continuation = digit & 32;
    value += (digit & 31) << shift;
    if (continuation) {
      shift += 5;
    } else {
      const negate = value & 1;
      value >>= 1;
      values.push(negate ? -value : value);
      value = 0;
      shift = 0;
    }
  }
  return { values, nextPos: i };
}

function buildGeneratedToOriginalLineMap(sourceMapJson) {
  const map = typeof sourceMapJson === 'string' ? JSON.parse(sourceMapJson) : sourceMapJson;
  const mappings = map.mappings ?? '';
  // genLine (1-based) -> array of [genCol (0-based), origLine (1-based)]
  const lineMappings = [[]];
  let genLine = 1;
  let genCol = 0;
  let origLine = 0; // 0-based in source map spec
  let i = 0;

  while (i < mappings.length) {
    const ch = mappings.charCodeAt(i);
    if (ch === 59) { // ';'
      genLine += 1;
      genCol = 0;
      lineMappings[genLine - 1] = [];
      i += 1;
      continue;
    }
    if (ch === 44) { // ','
      i += 1;
      continue;
    }
    const { values, nextPos } = decodeVlqSegment(mappings, i);
    i = nextPos;
    if (values.length >= 4) {
      genCol += values[0];
      origLine += values[2];
      lineMappings[genLine - 1].push([genCol, origLine + 1]);
    } else if (values.length >= 1) {
      genCol += values[0];
    }
  }

  return function lookupOriginalLine(targetGenLine, targetGenCol = 0) {
    const segs = lineMappings[targetGenLine - 1];
    if (!segs || segs.length === 0) {
      for (let g = targetGenLine - 2; g >= 0; g -= 1) {
        const prev = lineMappings[g];
        if (prev && prev.length > 0) return prev[prev.length - 1][1];
      }
      return targetGenLine;
    }
    let chosen = segs[0][1];
    for (let k = 0; k < segs.length; k += 1) {
      if (segs[k][0] <= targetGenCol) chosen = segs[k][1];
      else break;
    }
    return chosen;
  };
}

export function transpileToJs(rawSource, filename = 'file.ts') {
  const esbuild = loadEsbuild();
  let loader = 'js';
  if (/\.(?:tsx)$/.test(filename)) loader = 'tsx';
  else if (/\.(?:ts|mts|cts)$/.test(filename)) loader = 'ts';
  else if (/\.(?:jsx)$/.test(filename)) loader = 'jsx';

  if (loader === 'js') {
    // Validate JS syntax without altering offsets
    return {
      code: rawSource,
      lookupLine: (line) => line,
    };
  }

  const result = esbuild.transformSync(rawSource, {
    loader,
    jsx: 'automatic',
    format: 'esm',
    target: 'es2022',
    sourcemap: 'external',
    sourcesContent: false,
  });

  return {
    code: result.code,
    lookupLine: buildGeneratedToOriginalLineMap(result.map),
  };
}

export function isValidJsSyntax(jsCode) {
  try {
    const esbuild = loadEsbuild();
    esbuild.transformSync(jsCode, { loader: 'js', format: 'esm', target: 'es2022' });
    return true;
  } catch {
    return false;
  }
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'await', 'yield', 'in', 'instanceof', 'of', 'new', 'else', 'do',
]);

// Note: '<' and '</' intentionally excluded so JSX closing tags `</span></div>` never scan as regex
const REGEX_PRECEDING_PUNCTS = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', ';', '~', '^', '+', '-', '*', '%',
  '&&', '||', '??', '==', '!=', '===', '!==', '<=', '>=', '=>', '+=', '-=',
]);

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prevToken.text);
  if (prevToken.type === 'punct') return REGEX_PRECEDING_PUNCTS.has(prevToken.text);
  return false;
}

function scanRegexEnd(source, slashPos) {
  let i = slashPos + 1;
  let inCharClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') inCharClass = true;
    else if (ch === ']') inCharClass = false;
    else if (ch === '/' && !inCharClass) {
      i += 1;
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1;
      return i;
    }
    i += 1;
  }
  return -1;
}

export function tokenizeJsCode(source, lookupLine = (l) => l) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const templateBraceStack = [];

  const mapPosLine = (genLine, offset) => lookupLine(genLine, Math.max(0, offset - lineStart));

  function advanceNewlines(endIdx) {
    while (i < endIdx) {
      if (source[i] === '\n') {
        line += 1;
        lineStart = i + 1;
      }
      i += 1;
    }
  }

  function scanTemplateChunk(startIdx, startGenLine, startLineOffset, isHead) {
    let cur = startIdx + 1;
    let curLine = startGenLine;
    let curLineStart = startLineOffset;
    const mappedLine = lookupLine(startGenLine, Math.max(0, startIdx - startLineOffset));
    while (cur < len) {
      const ch = source[cur];
      if (ch === '\n') {
        curLine += 1;
        curLineStart = cur + 1;
        cur += 1;
        continue;
      }
      if (ch === '\\') {
        if (source[cur + 1] === '\n') {
          curLine += 1;
          curLineStart = cur + 2;
        }
        cur += 2;
        continue;
      }
      if (ch === '$' && source[cur + 1] === '{') {
        const text = source.slice(startIdx, cur + 2);
        tokens.push({
          type: 'template', text, value: text.slice(1, -2),
          start: startIdx, end: cur + 2, genLine: startGenLine, line: mappedLine,
          complete: false, isHead,
        });
        templateBraceStack.push(0);
        i = cur + 2;
        line = curLine;
        lineStart = curLineStart;
        return;
      }
      if (ch === '`') {
        const text = source.slice(startIdx, cur + 1);
        tokens.push({
          type: 'template', text, value: text.slice(1, -1),
          start: startIdx, end: cur + 1, genLine: startGenLine, line: mappedLine,
          complete: true, isHead,
        });
        i = cur + 1;
        line = curLine;
        lineStart = curLineStart;
        return;
      }
      cur += 1;
    }
    const text = source.slice(startIdx);
    tokens.push({
      type: 'template', text, value: text.slice(1),
      start: startIdx, end: len, genLine: startGenLine, line: mappedLine,
      complete: true, isHead,
    });
    i = len;
    line = curLine;
    lineStart = curLineStart;
  }

  while (i < len) {
    const ch = source[i];

    if (ch === '\n') {
      line += 1;
      lineStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f') {
      i += 1;
      continue;
    }

    if (ch === '/' && source[i + 1] === '/') {
      let end = source.indexOf('\n', i + 2);
      if (end === -1) end = len;
      i = end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      let end = source.indexOf('*/', i + 2);
      end = end === -1 ? len : end + 2;
      advanceNewlines(end);
      continue;
    }

    if (ch === '}' && templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 0) {
      templateBraceStack.pop();
      scanTemplateChunk(i, line, lineStart, false);
      continue;
    }

    if (ch === '\'' || ch === '"') {
      const start = i;
      const startGenLine = line;
      const mappedLine = mapPosLine(line, start);
      let cur = i + 1;
      let val = '';
      while (cur < len) {
        const c = source[cur];
        if (c === '\n' || c === '\r') break;
        if (c === '\\') {
          val += source[cur + 1] ?? '';
          cur += 2;
          continue;
        }
        if (c === ch) {
          cur += 1;
          break;
        }
        val += c;
        cur += 1;
      }
      tokens.push({ type: 'string', text: source.slice(start, cur), value: val, start, end: cur, genLine: startGenLine, line: mappedLine });
      i = cur;
      continue;
    }

    if (ch === '`') {
      scanTemplateChunk(i, line, lineStart, true);
      continue;
    }

    if (ch === '/' && source[i + 1] !== '>' && canStartRegex(tokens[tokens.length - 1])) {
      const regEnd = scanRegexEnd(source, i);
      if (regEnd !== -1) {
        const mappedLine = mapPosLine(line, i);
        tokens.push({ type: 'regex', text: source.slice(i, regEnd), value: source.slice(i, regEnd), start: i, end: regEnd, genLine: line, line: mappedLine });
        i = regEnd;
        continue;
      }
    }

    if ((ch >= '0' && ch <= '9') || (ch === '.' && source[i + 1] >= '0' && source[i + 1] <= '9')) {
      const start = i;
      const mappedLine = mapPosLine(line, start);
      i += 1;
      while (i < len && /[0-9a-fA-FxXoObB_n.]/.test(source[i])) i += 1;
      const text = source.slice(start, i);
      tokens.push({ type: 'number', text, value: Number(text.replace(/_/g, '')), start, end: i, genLine: line, line: mappedLine });
      continue;
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      const mappedLine = mapPosLine(line, start);
      i += 1;
      while (i < len && /[a-zA-Z0-9_$]/.test(source[i])) i += 1;
      const text = source.slice(start, i);
      tokens.push({ type: 'ident', text, value: text, start, end: i, genLine: line, line: mappedLine });
      continue;
    }

    const three = source.slice(i, i + 3);
    const two = source.slice(i, i + 2);
    let punct = ch;
    if (three === '===' || three === '!==' || three === '...' || three === '>>>' || three === '??=' || three === '&&=' || three === '||=') {
      punct = three;
    } else if (
      two === '</' || two === '/>' || two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '=>' ||
      two === '&&' || two === '||' || two === '??' || two === '?.' || two === '++' ||
      two === '--' || two === '+=' || two === '-=' || two === '*=' || two === '/='
    ) {
      punct = two;
    }

    if (punct === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
    } else if (punct === '}' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] -= 1;
    }

    const mappedLine = mapPosLine(line, i);
    tokens.push({ type: 'punct', text: punct, value: punct, start: i, end: i + punct.length, genLine: line, line: mappedLine });
    i += punct.length;
  }

  const stack = [];
  const pairs = { '(': ')', '{': '}', '[': ']' };
  const closers = new Set([')', '}', ']']);
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const t = tokens[idx];
    if (t.type !== 'punct') continue;
    if (pairs[t.text]) {
      stack.push({ idx, expected: pairs[t.text] });
    } else if (closers.has(t.text)) {
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s].expected === t.text) {
          const opener = stack[s].idx;
          tokens[opener].match = idx;
          tokens[idx].match = opener;
          stack.length = s;
          break;
        }
      }
    }
  }

  return tokens;
}

export function tokenizeWithCode(rawSource, filename = 'file.ts') {
  try {
    const { code, lookupLine } = transpileToJs(rawSource, filename);
    return { code, tokens: tokenizeJsCode(code, lookupLine), transpiled: true };
  } catch {
    return { code: rawSource, tokens: tokenizeJsCode(rawSource), transpiled: false };
  }
}

export function tokenize(rawSource, filename = 'file.ts') {
  return tokenizeWithCode(rawSource, filename).tokens;
}

export function splitTopLevelArgs(tokens, openParenIdx, closeParenIdx) {
  const args = [];
  let curStart = openParenIdx + 1;
  let i = curStart;
  while (i < closeParenIdx) {
    const t = tokens[i];
    if (t.type === 'punct' && (t.text === '(' || t.text === '{' || t.text === '[') && t.match !== undefined && t.match < closeParenIdx) {
      i = t.match + 1;
      continue;
    }
    if (t.type === 'punct' && t.text === ',') {
      if (i > curStart) args.push(tokens.slice(curStart, i));
      curStart = i + 1;
    }
    i += 1;
  }
  if (closeParenIdx > curStart) {
    args.push(tokens.slice(curStart, closeParenIdx));
  }
  return args;
}

export function readDottedCallee(tokens, openParenIdx) {
  let idx = openParenIdx - 1;
  if (idx < 0 || tokens[idx].type !== 'ident') return '';
  if (idx - 1 >= 0 && tokens[idx - 1].type === 'ident' && (tokens[idx - 1].text === 'function' || tokens[idx - 1].text === 'class')) {
    return '';
  }
  const parts = [tokens[idx].text];
  idx -= 1;
  while (idx - 1 >= 0 && tokens[idx].type === 'punct' && (tokens[idx].text === '.' || tokens[idx].text === '?.') && tokens[idx - 1].type === 'ident') {
    parts.unshift(tokens[idx - 1].text);
    idx -= 2;
  }
  return parts.join('.');
}

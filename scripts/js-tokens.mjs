import { stripTypeScriptTypes } from 'node:module';

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'await', 'yield', 'in', 'instanceof', 'of', 'new', 'else', 'do',
]);

const REGEX_PRECEDING_PUNCTS = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', ';', '~', '^', '+', '-', '*', '%',
  '&&', '||', '??', '==', '!=', '===', '!==', '<', '<=', '>', '>=', '=>', '+=', '-=',
]);

export function stripTypesPreserveOffsets(source, filename = 'file.ts') {
  if (!/\.(?:ts|mts|cts)$/.test(filename)) return source;
  try {
    return stripTypeScriptTypes(source, { mode: 'strip' });
  } catch {
    return source;
  }
}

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

export function tokenize(rawSource, filename = 'file.ts') {
  const source = stripTypesPreserveOffsets(rawSource, filename);
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  const templateBraceStack = [];

  function advanceNewlines(endIdx) {
    while (i < endIdx) {
      if (source[i] === '\n') line += 1;
      i += 1;
    }
  }

  function scanTemplateChunk(startIdx, startLine, isHead) {
    let cur = startIdx + 1;
    let curLine = startLine;
    while (cur < len) {
      const ch = source[cur];
      if (ch === '\n') {
        curLine += 1;
        cur += 1;
        continue;
      }
      if (ch === '\\') {
        if (source[cur + 1] === '\n') curLine += 1;
        cur += 2;
        continue;
      }
      if (ch === '$' && source[cur + 1] === '{') {
        const text = source.slice(startIdx, cur + 2);
        tokens.push({ type: 'template', text, value: text.slice(1, -2), start: startIdx, end: cur + 2, line: startLine, complete: false, isHead });
        templateBraceStack.push(0);
        i = cur + 2;
        line = curLine;
        return;
      }
      if (ch === '`') {
        const text = source.slice(startIdx, cur + 1);
        tokens.push({ type: 'template', text, value: text.slice(1, -1), start: startIdx, end: cur + 1, line: startLine, complete: true, isHead });
        i = cur + 1;
        line = curLine;
        return;
      }
      cur += 1;
    }
    const text = source.slice(startIdx);
    tokens.push({ type: 'template', text, value: text.slice(1), start: startIdx, end: len, line: startLine, complete: true, isHead });
    i = len;
    line = curLine;
  }

  while (i < len) {
    const ch = source[i];

    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f') {
      i += 1;
      continue;
    }

    // Comments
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

    // Resume template literal when closing `${ ... }`
    if (ch === '}' && templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 0) {
      templateBraceStack.pop();
      scanTemplateChunk(i, line, false);
      continue;
    }

    // Strings (single-line safe even in JSX text)
    if (ch === '\'' || ch === '"') {
      const start = i;
      const startLine = line;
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
      tokens.push({ type: 'string', text: source.slice(start, cur), value: val, start, end: cur, line: startLine });
      i = cur;
      continue;
    }

    // Template literals
    if (ch === '`') {
      scanTemplateChunk(i, line, true);
      continue;
    }

    // Regex literals
    if (ch === '/' && source[i + 1] !== '>' && canStartRegex(tokens[tokens.length - 1])) {
      const regEnd = scanRegexEnd(source, i);
      if (regEnd !== -1) {
        tokens.push({ type: 'regex', text: source.slice(i, regEnd), value: source.slice(i, regEnd), start: i, end: regEnd, line });
        i = regEnd;
        continue;
      }
    }

    // Numbers
    if ((ch >= '0' && ch <= '9') || (ch === '.' && source[i + 1] >= '0' && source[i + 1] <= '9')) {
      const start = i;
      i += 1;
      while (i < len && /[0-9a-fA-FxXoObB_n.]/.test(source[i])) i += 1;
      const text = source.slice(start, i);
      tokens.push({ type: 'number', text, value: Number(text.replace(/_/g, '')), start, end: i, line });
      continue;
    }

    // Identifiers & keywords
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[a-zA-Z0-9_$]/.test(source[i])) i += 1;
      const text = source.slice(start, i);
      tokens.push({ type: 'ident', text, value: text, start, end: i, line });
      continue;
    }

    // Multi-char operators & punctuators
    const three = source.slice(i, i + 3);
    const two = source.slice(i, i + 2);
    let punct = ch;
    if (three === '===' || three === '!==' || three === '...' || three === '>>>' || three === '??=' || three === '&&=' || three === '||=') {
      punct = three;
    } else if (
      two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '=>' ||
      two === '&&' || two === '||' || two === '??' || two === '?.' || two === '++' ||
      two === '--' || two === '+=' || two === '-=' || two === '*=' || two === '/=' || two === '/>'
    ) {
      punct = two;
    }

    if (punct === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
    } else if (punct === '}' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] -= 1;
    }

    tokens.push({ type: 'punct', text: punct, value: punct, start: i, end: i + punct.length, line });
    i += punct.length;
  }

  // Pair brackets (), {}, []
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

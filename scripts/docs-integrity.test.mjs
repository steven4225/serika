import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MAX_AGENTS_MD_LINES = 80;
const MAX_AGENTS_MD_BYTES = 8192;
const BUILTIN_PNPM_COMMANDS = new Set(['install', 'add', 'remove', 'exec', 'dlx', 'run', 'rebuild', 'why']);
const ACTIVE_ENTRY_DOCS = [
  'AGENTS.md',
  'apps/desktop/AGENTS.md',
  'docs/security-invariants.md',
  'docs/architecture-v2.md',
  'docs/INDEX.md',
];
const INLINE_PATH_DOCS = new Set([
  'AGENTS.md',
  'apps/desktop/AGENTS.md',
  'docs/security-invariants.md',
]);
const SEALED_FROM_ACTIVE_DOCS = [
  'AGENTS.md',
  'apps/desktop/AGENTS.md',
  'docs/security-invariants.md',
  'docs/architecture-v2.md',
];

function countLines(text) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return text.length > 0 && text.charCodeAt(text.length - 1) !== 10 ? count + 1 : count;
}

function stripFencedBlocks(text) {
  return text.replace(/^[ \t]*(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?^[ \t]*\1[ \t]*\r?$/gm, '');
}

function scanInlineCodeSpans(unfencedText) {
  const spans = [];
  let plain = '';
  let i = 0;
  const len = unfencedText.length;

  while (i < len) {
    if (unfencedText.charCodeAt(i) !== 96) { // '`'
      plain += unfencedText[i];
      i += 1;
      continue;
    }
    let tickCount = 0;
    while (i + tickCount < len && unfencedText.charCodeAt(i + tickCount) === 96) {
      tickCount += 1;
    }
    let search = i + tickCount;
    let matchedClose = -1;
    while (search < len) {
      const nextTick = unfencedText.indexOf('`', search);
      if (nextTick === -1) break;
      let closeCount = 0;
      while (nextTick + closeCount < len && unfencedText.charCodeAt(nextTick + closeCount) === 96) {
        closeCount += 1;
      }
      if (closeCount === tickCount) {
        matchedClose = nextTick;
        break;
      }
      search = nextTick + closeCount;
    }
    if (matchedClose !== -1) {
      spans.push(unfencedText.slice(i + tickCount, matchedClose));
      i = matchedClose + tickCount;
    } else {
      plain += unfencedText.slice(i, i + tickCount);
      i += tickCount;
    }
  }
  return { plain, spans };
}

function stripFencedAndInlineCode(text) {
  return scanInlineCodeSpans(stripFencedBlocks(text)).plain;
}

function isHiddenNonGithubPath(relPath) {
  return relPath.split('/').some(seg => seg.startsWith('.') && seg !== '.github');
}

async function listMarkdownFiles(root) {
  if (existsSync(join(root, '.git'))) {
    try {
      const out = execFileSync(
        'git',
        ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      );
      return out
        .split('\0')
        .filter(
          p =>
            p.endsWith('.md') &&
            !isHiddenNonGithubPath(p) &&
            existsSync(resolve(root, p)) &&
            statSync(resolve(root, p)).isFile(),
        );
    } catch {
      // Fall back to directory walk below
    }
  }
  const found = [];
  const skip = new Set(['node_modules', 'dist', 'out']);
  async function walk(cur) {
    for (const entry of await readdir(cur, { withFileTypes: true })) {
      if (skip.has(entry.name) || (entry.name.startsWith('.') && entry.name !== '.github')) continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        found.push(relative(root, full).split(sep).join('/'));
      }
    }
  }
  await walk(root);
  return found;
}

async function collectMarkdownAnchors(absFile, cache) {
  if (cache.has(absFile)) return cache.get(absFile);
  const raw = stripFencedBlocks(await readFile(absFile, 'utf8'));
  const anchors = new Set();
  const seenCounts = new Map();

  for (const m of raw.matchAll(/<(?:a|h[1-6])\b[^>]*\b(?:id|name)=["']([^"']+)["']/g)) {
    anchors.add(m[1]);
  }
  for (const line of raw.split('\n')) {
    const h = line.match(/^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?$/);
    if (!h) continue;
    const title = h[1]
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .trim()
      .toLowerCase();
    const slug = [...title]
      .filter(c => /[\p{L}\p{N}\p{M} _-]/u.test(c))
      .join('')
      .replace(/ /g, '-');
    const n = seenCounts.get(slug) ?? 0;
    seenCounts.set(slug, n + 1);
    anchors.add(n ? `${slug}-${n}` : slug);
  }
  cache.set(absFile, anchors);
  return anchors;
}

export async function validateRepositoryDocs(root = REPO_ROOT) {
  const errors = [];
  const anchorCache = new Map();

  // 1. Root AGENTS.md line & byte budget (keep context high-signal, <= 80 lines and <= 8 KiB)
  const agentsPath = resolve(root, 'AGENTS.md');
  if (existsSync(agentsPath)) {
    const agentsText = await readFile(agentsPath, 'utf8');
    const lines = countLines(agentsText);
    const bytes = Buffer.byteLength(agentsText, 'utf8');
    if (lines > MAX_AGENTS_MD_LINES) {
      errors.push(`AGENTS.md 当前 ${lines} 行，超过 ${MAX_AGENTS_MD_LINES} 行导航卡上限；请将细节下沉至专题文档或 pnpm verify 脚本。`);
    }
    if (bytes > MAX_AGENTS_MD_BYTES) {
      errors.push(`AGENTS.md 当前 ${bytes} 字节，超过 ${MAX_AGENTS_MD_BYTES} 字节上限；禁止通过合并长行绕过行数预算。`);
    }
  }

  // 2. Local Markdown links & heading anchors across all Markdown files
  const mdFiles = await listMarkdownFiles(root);
  for (const rel of mdFiles) {
    const abs = resolve(root, rel);
    const prose = stripFencedAndInlineCode(await readFile(abs, 'utf8'));
    const targets = [
      ...[...prose.matchAll(/!?\[[^\]\n]*\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+[^)]*)?\)/g)].map(m => m[1]),
      ...[...prose.matchAll(/^ {0,3}\[[^\]\n]+\]:\s*(<[^>]+>|\S+)/gm)].map(m => m[1]),
      ...[...prose.matchAll(/<[^>]*\b(?:href|src)=["']([^"']+)["']/g)].map(m => m[1]),
    ];

    for (const raw of targets) {
      const cleaned = raw.replace(/^<|>$/g, '');
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned) || cleaned.startsWith('//')) continue;
      const hashIdx = cleaned.indexOf('#');
      const pathPart = decodeURIComponent(hashIdx === -1 ? cleaned : cleaned.slice(0, hashIdx));
      const fragPart = hashIdx === -1 ? '' : decodeURIComponent(cleaned.slice(hashIdx + 1));
      const dest = !pathPart
        ? abs
        : pathPart.startsWith('/')
          ? resolve(root, pathPart.slice(1))
          : resolve(dirname(abs), pathPart);

      if (!existsSync(dest)) {
        errors.push(`${rel} 存在失效本地链接 "${cleaned}"（目标文件不存在）。`);
      } else if (fragPart && dest.endsWith('.md') && statSync(dest).isFile()) {
        const anchors = await collectMarkdownAnchors(dest, anchorCache);
        if (!anchors.has(fragPart)) {
          errors.push(`${rel} 存在失效标题锚点 "${cleaned}"（目标文件缺少 #${fragPart}）。`);
        }
      }
    }
  }

  // 3. Inline code repo paths & pnpm script commands in active entry docs
  const rootPkgPath = resolve(root, 'package.json');
  const desktopPkgPath = resolve(root, 'apps/desktop/package.json');
  const rootScripts = existsSync(rootPkgPath) ? Object.keys(JSON.parse(await readFile(rootPkgPath, 'utf8')).scripts ?? {}) : [];
  const desktopScripts = existsSync(desktopPkgPath) ? Object.keys(JSON.parse(await readFile(desktopPkgPath, 'utf8')).scripts ?? {}) : [];
  const rootScriptSet = new Set(rootScripts);
  const desktopScriptSet = new Set(desktopScripts);

  for (const rel of ACTIVE_ENTRY_DOCS) {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) continue;
    const raw = await readFile(abs, 'utf8');
    const { spans } = scanInlineCodeSpans(stripFencedBlocks(raw));

    for (const rawSpan of spans) {
      if (rawSpan.includes('\n')) continue;
      const span = rawSpan.trim();

      // Check inline repository file/dir paths in standing instruction docs (without globs or `..` range shorthand)
      if (
        INLINE_PATH_DOCS.has(rel) &&
        /^(?:AGENTS\.md|README\.md|(?:docs|packages|apps|scripts|examples)\/[A-Za-z0-9_./-]+)$/.test(span) &&
        !span.includes('*') &&
        !span.includes('..')
      ) {
        if (!existsSync(resolve(root, span))) {
          errors.push(`${rel} 引用了不存在的仓库路径 \`${span}\`。`);
        }
      }

      // Check `pnpm <script>` or `pnpm --filter @serika/desktop <script>` commands
      const desktopCmd = span.match(/^pnpm\s+--filter\s+@serika\/desktop\s+([a-zA-Z0-9:_-]+)(?:\s|$)/);
      if (desktopCmd) {
        const scriptName = desktopCmd[1];
        if (!BUILTIN_PNPM_COMMANDS.has(scriptName) && !desktopScriptSet.has(scriptName)) {
          errors.push(`${rel} 引用了 apps/desktop/package.json 中不存在的脚本命令 \`${span}\`。`);
        }
        continue;
      }
      const rootCmd = span.match(/^pnpm\s+([a-zA-Z0-9:_-]+)(?:\s|$)/);
      if (rootCmd) {
        const scriptName = rootCmd[1];
        if (!BUILTIN_PNPM_COMMANDS.has(scriptName) && !rootScriptSet.has(scriptName)) {
          errors.push(`${rel} 引用了根目录 package.json 中不存在的脚本命令 \`${span}\`。`);
        }
      }
    }
  }

  // 4. Sealed historical artifacts must not leak back into active entry docs (or active top half of docs/INDEX.md)
  for (const rel of SEALED_FROM_ACTIVE_DOCS) {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) continue;
    const raw = await readFile(abs, 'utf8');
    if (raw.includes('agents-constraints-2026-10-20.md')) {
      errors.push(`${rel} 不得重新引用已封存的 64KB 历史旧约束 agents-constraints-2026-10-20.md（请统一指向 docs/security-invariants.md）。`);
    }
    if (raw.includes('development-task-template.md')) {
      errors.push(`${rel} 不得引用已退役的 development-task-template.md。`);
    }
  }
  for (const rel of ACTIVE_ENTRY_DOCS) {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) continue;
    const raw = await readFile(abs, 'utf8');
    if (/AGENTS\.md[^\n]*第\s*7\s*节/.test(raw)) {
      errors.push(`${rel} 存在已失效的 "AGENTS.md 第 7 节" 悬空引用。`);
    }
  }
  const indexPath = resolve(root, 'docs/INDEX.md');
  if (existsSync(indexPath)) {
    const indexRaw = await readFile(indexPath, 'utf8');
    const activeSection = indexRaw.split(/^## 历史批次/m)[0] ?? '';
    if (activeSection.includes('agents-constraints-2026-10-20.md') || activeSection.includes('development-task-template.md')) {
      errors.push('docs/INDEX.md 的现行分区不得挂载已退役的旧约束或旧开发任务模板（仅可保留在“历史批次”归档区）。');
    }
  }

  return errors;
}

describe('repository documentation integrity & AGENTS.md budget', () => {
  test('all repository Markdown links, anchors, active entry paths, pnpm commands, and AGENTS.md <= 80-line budget hold', async () => {
    const errors = await validateRepositoryDocs(REPO_ROOT);
    assert.deepEqual(errors, []);
  });

  test('rejects bloated AGENTS.md, broken links/anchors, fake pnpm commands, missing paths, and sealed legacy regressions', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'serika-docs-integrity-'));
    try {
      await mkdir(join(fixture, 'docs'), { recursive: true });
      await mkdir(join(fixture, 'apps/desktop'), { recursive: true });
      await writeFile(join(fixture, 'package.json'), JSON.stringify({ scripts: { verify: 'echo ok' } }));
      await writeFile(join(fixture, 'apps/desktop/package.json'), JSON.stringify({ scripts: { smoke: 'echo ok' } }));
      await writeFile(join(fixture, 'docs/security-invariants.md'), '# 安全底线\n\n## 1. 权限\n');
      await writeFile(
        join(fixture, 'docs/INDEX.md'),
        '# 索引\n\n- [旧模板回流](legacy/development-task-template.md)\n\n## 历史批次\n',
      );
      await mkdir(join(fixture, 'docs/legacy'), { recursive: true });
      await writeFile(join(fixture, 'docs/legacy/development-task-template.md'), '# 旧模板\n');

      // 85-line & >8KiB AGENTS.md + missing path + fake pnpm script + missing anchor + sealed legacy reference
      const bloatedLines = [
        '# AGENTS',
        '- 失效链接：[bad](docs/not-found.md) 与失效锚点：[bad-anchor](docs/security-invariants.md#不存在的章节)',
        '- 失效内联路径：`packages/core/src/ghost.ts`',
        '- 失效脚本命令：`pnpm verify:nonexistent` 与 `pnpm --filter @serika/desktop fake:smoke`',
        '- 违规回引旧约束：见 docs/legacy/agents-constraints-2026-10-20.md 与 AGENTS.md 第 7 节',
        ...Array.from({ length: 80 }, (_, i) => `- 填充规则 ${i} ${'长'.repeat(60)}`),
      ].join('\n');
      await writeFile(join(fixture, 'AGENTS.md'), `${bloatedLines}\n`);

      const errors = await validateRepositoryDocs(fixture);
      const joined = errors.join('\n');
      assert.match(joined, /超过 80 行导航卡上限/);
      assert.match(joined, /超过 8192 字节上限/);
      assert.match(joined, /docs\/INDEX\.md 的现行分区不得挂载已退役/);
      assert.match(joined, /失效本地链接 "docs\/not-found\.md"/);
      assert.match(joined, /失效标题锚点 "docs\/security-invariants\.md#不存在的章节"/);
      assert.match(joined, /不存在的仓库路径 `packages\/core\/src\/ghost\.ts`/);
      assert.match(joined, /不存在的脚本命令 `pnpm verify:nonexistent`/);
      assert.match(joined, /不存在的脚本命令 `pnpm --filter @serika\/desktop fake:smoke`/);
      assert.match(joined, /不得重新引用已封存的 64KB 历史旧约束/);
      assert.match(joined, /悬空引用/);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  test('ignores untracked hidden dot-directories (except .github) and handles multi-backtick spans & list-indented code fences', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'serika-docs-edge-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: fixture, stdio: 'ignore' });
      await mkdir(join(fixture, '.claude/commands'), { recursive: true });
      await mkdir(join(fixture, '.worktrees'), { recursive: true });
      await mkdir(join(fixture, '.github'), { recursive: true });
      await writeFile(join(fixture, 'package.json'), JSON.stringify({ scripts: { verify: 'echo ok' } }));

      // Untracked local agent/worktree scratch Markdown with placeholder links must be ignored
      await writeFile(join(fixture, '.claude/commands/local.md'), 'See [placeholder](nonexistent-scratch.md)\n');
      await writeFile(join(fixture, '.worktrees/notes.md'), 'See [draft](nonexistent-draft.md)\n');

      // .github Markdown IS part of repo docs and must still be validated
      await writeFile(join(fixture, '.github/CONTRIBUTING.md'), 'Broken [link](missing-from-github.md)\n');

      // Multi-backtick inline code with single inner backtick + 4-space list-indented fenced block must not false-positive
      await writeFile(
        join(fixture, 'AGENTS.md'),
        [
          '# AGENTS',
          '- 双反引号内嵌单反引号：`` ` `` 后面紧跟 `[not-a-link](fake-inline.md)` 以及 `pnpm verify`',
          '10. 列表缩进四空格围栏示例：',
          '',
          '    ```md',
          '    [example](fake-fenced.md)',
          '    `pnpm fake:inside:fence`',
          '    ```',
        ].join('\n') + '\n',
      );

      const errors = await validateRepositoryDocs(fixture);
      assert.equal(errors.length, 1, errors.join('\n'));
      assert.match(errors[0], /\.github\/CONTRIBUTING\.md 存在失效本地链接 "missing-from-github\.md"/);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });
});

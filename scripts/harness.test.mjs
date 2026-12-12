import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runHarnessCheck } from './harness-check.mjs';
import { tokenize } from './js-tokens.mjs';
import { classifyTestTargets } from './test-file.mjs';
import { runWithManagedHome } from './test-home.mjs';
import { generateMutationsForSource, proveTests } from './test-prove.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function initMiniRepo(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Harness Test']);
  git(dir, ['config', 'user.email', 'harness@serika.local']);
  return dir;
}

describe('test-home automatic temporary isolation', () => {
  test('auto-creates temporary SERIKA_HOME when --home is empty and cleans up on pass', async () => {
    const root = await mkdtemp(join(tmpdir(), 'serika-auto-home-check-'));
    const protectedRoot = join(root, 'protected');
    const markerFile = join(root, 'recorded-home.txt');
    await mkdir(protectedRoot, { recursive: true });
    try {
      const code = await runWithManagedHome({
        home: '',
        protectedRoot,
        command: [
          process.execPath,
          '-e',
          `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, process.env.SERIKA_HOME);`,
        ],
      });
      assert.equal(code, 0);
      const usedHome = execFileSync('/bin/cat', [markerFile], { encoding: 'utf8' }).trim();
      assert.match(usedHome, /serika-test-home-/);
      assert.equal(existsSync(usedHome), false, 'passing auto-home must be automatically deleted');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('preserves temporary SERIKA_HOME on failure and rejects relative explicit --home', async () => {
    const root = await mkdtemp(join(tmpdir(), 'serika-auto-home-fail-'));
    const protectedRoot = join(root, 'protected');
    const markerFile = join(root, 'failed-home.txt');
    await mkdir(protectedRoot, { recursive: true });
    let preservedHome = '';
    try {
      await assert.rejects(() =>
        runWithManagedHome({ home: 'relative/not-allowed', protectedRoot, command: [process.execPath, '-e', ''] }),
      );
      const code = await runWithManagedHome({
        home: '',
        protectedRoot,
        command: [
          process.execPath,
          '-e',
          `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, process.env.SERIKA_HOME); process.exit(2);`,
        ],
      });
      assert.equal(code, 2);
      preservedHome = execFileSync('/bin/cat', [markerFile], { encoding: 'utf8' }).trim();
      assert.equal(existsSync(preservedHome), true, 'failed auto-home must remain for post-mortem inspection');
      const entries = await readdir(preservedHome);
      assert.equal(entries.some(name => name.startsWith('write-guard-')), true);
    } finally {
      if (preservedHome) await rm(preservedHome, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('test-file target classification & bad-input handling', () => {
  test('maps runtime src, desktop tsx, and mjs tests while rejecting non-test files with sibling suggestion', () => {
    const classified = classifyTestTargets(
      [
        'packages/core/src/canonical-hash.test.ts',
        'apps/desktop/src/renderer/src/conversation.test.ts',
        'scripts/test-home.test.mjs',
      ],
      REPO_ROOT,
    );
    assert.equal(classified.needsRuntimeBuild, true);
    assert.equal(classified.nodeTargets.length, 2);
    assert.match(classified.nodeTargets[0], /packages\/core\/dist\/canonical-hash\.test\.js$/);
    assert.deepEqual(classified.desktopTsxTargets, ['src/renderer/src/conversation.test.ts']);

    assert.throws(
      () => classifyTestTargets(['packages/core/src/canonical-hash.ts'], REPO_ROOT),
      /pnpm test:file packages\/core\/src\/canonical-hash\.test\.ts/,
    );
    assert.throws(() => classifyTestTargets(['../outside.test.mjs'], REPO_ROOT), /必须位于仓库内/);
    assert.throws(() => classifyTestTargets([], REPO_ROOT), /用法：pnpm test:file/);
  });
});

describe('js-tokens & harness-check mechanical anti-cheating gates', () => {
  test('ignores fake patterns inside comments, regex literals, and TSX JSX elements without false positives', () => {
    const trickyTsx = [
      '// it.skip("commented out", () => { assert.ok(true); })',
      'const re = /"odd quote inside regex"|<Tag/;',
      'const msg = `template ${1 + 1} with readAppSource() text`;',
      'const view = <button data-testid="send">Send</button>;',
      'it("real check", () => { assert.equal(re.test("<Tag"), true); void view; });',
    ].join('\n');
    const tokens = tokenize(trickyTsx, 'sample.test.tsx');
    assert.equal(tokens.some(t => t.type === 'ident' && t.text === 'readAppSource'), false);
    assert.equal(tokens.some(t => t.type === 'ident' && t.text === 'button'), true);

    const typedTs = 'export function pick(x: { id: string }): string { return x.id; }';
    const tsTokens = tokenize(typedTs, 'sample.ts');
    assert.equal(tsTokens.some(t => t.type === 'ident' && t.text === 'string'), false, 'TS type annotations must be stripped on .ts files');
  });

  test('catches big-file bloat, source-regex tests, skips, tautology assertions, empty tests, and core boundary leaks', async () => {
    const repo = await initMiniRepo('serika-harness-gate-');
    try {
      await mkdir(join(repo, 'packages/core/src'), { recursive: true });
      await mkdir(join(repo, 'apps/desktop/src/renderer/src'), { recursive: true });

      // Base commit with clean test and clean big file
      await writeFile(
        join(repo, 'apps/desktop/src/renderer/src/App.tsx'),
        `${Array.from({ length: 10 }, (_, i) => `export const line${i} = ${i};`).join('\n')}\n`,
      );
      await writeFile(
        join(repo, 'packages/core/src/base.test.ts'),
        'import assert from "node:assert/strict";\nimport { it } from "node:test";\nit("locks value", () => { const x = 2; assert.equal(x, 2); });\n',
      );
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'base']);

      // Branch sabotage:
      // 1. Expand App.tsx past 767 lines
      await writeFile(
        join(repo, 'apps/desktop/src/renderer/src/App.tsx'),
        `${Array.from({ length: 770 }, (_, i) => `export const line${i} = ${i};`).join('\n')}\n`,
      );
      // 2. Illegal import inside packages/core
      await writeFile(
        join(repo, 'packages/core/src/leak.ts'),
        'import { BrowserWindow } from "electron";\nexport const w = BrowserWindow;\n',
      );
      // 3. Cheating test file: source read, unconditional skip, constant tautologies, zero-assertion test
      await writeFile(
        join(repo, 'apps/desktop/src/renderer/src/cheating.test.ts'),
        [
          'import assert from "node:assert/strict";',
          'import { readFile } from "node:fs/promises";',
          'import { it } from "node:test";',
          'it("reads tsx source string", async () => {',
          '  const s = await readFile(new URL("./App.tsx", import.meta.url), "utf8");',
          '  assert.match(s, /line0/);',
          '});',
          'it.skip("hides broken behavior", () => { assert.equal(1, 2); });',
          'it("tautology truthy", () => { assert.ok(true); });',
          'it("tautology equal", () => { assert.equal("same", "same"); });',
          'it("empty shell without assertion", () => { const v = 1 + 1; void v; });',
        ].join('\n'),
      );
      // 4. Delete pre-existing base.test.ts without authorization
      await rm(join(repo, 'packages/core/src/base.test.ts'));

      const report = await runHarnessCheck({ root: repo, base: 'main', env: {} });
      assert.equal(report.ok, false);
      const joined = report.errors.join('\n');
      assert.match(joined, /App\.tsx 当前 770 行，超出上限 767 行/);
      assert.match(joined, /packages\/core 违规导入 "electron"/);
      assert.match(joined, /读取 \.ts\/\.tsx 源码做字符串匹配的假测试/);
      assert.match(joined, /禁止无条件跳过测试 it\.skip/);
      assert.match(joined, /禁止恒真假断言 assert\.ok\(true\)/);
      assert.match(joined, /禁止左右两侧为相同常量的假断言/);
      assert.match(joined, /空壳测试 it\("empty shell without assertion"\)/);
      assert.match(joined, /base\.test\.ts 禁止直接删除已有测试文件凑绿/);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test('enforces harness self-protection tamper lock once harness-check.mjs exists on base', async () => {
    const repo = await initMiniRepo('serika-tamper-lock-');
    try {
      await mkdir(join(repo, 'scripts'), { recursive: true });
      await writeFile(
        join(repo, 'scripts/harness-check.mjs'),
        'export const MAX_FILE_LINES = Object.freeze({ "apps/desktop/src/renderer/src/App.tsx": 767 });\n',
      );
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'base with harness']);

      // Simulate an agent modifying scripts/harness-check.mjs to bypass a gate
      await writeFile(
        join(repo, 'scripts/harness-check.mjs'),
        'export const MAX_FILE_LINES = Object.freeze({ "apps/desktop/src/renderer/src/App.tsx": 999 });\n',
      );

      const blocked = await runHarnessCheck({ root: repo, base: 'main', env: {} });
      assert.equal(blocked.ok, false);
      assert.match(blocked.errors.join('\n'), /HARNESS_TAMPER_LOCK/);

      const authorized = await runHarnessCheck({
        root: repo,
        base: 'main',
        env: { SERIKA_ALLOW_HARNESS_EDIT: '1' },
      });
      assert.equal(authorized.ok, true);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

describe('test-prove adversarial fake-test detection (revert + diff mutation)', () => {
  test('generates loop-safe mutations without mutating while/for conditions', () => {
    const code = [
      'export function clamp(n) {',
      '  while (n > 100) { n -= 10; }',
      '  if (n < 0) return 0;',
      '  return n;',
      '}',
    ].join('\n');
    const mutants = generateMutationsForSource('clamp.mjs', code, new Set([2, 3]));
    assert.equal(mutants.some(m => m.line === 2), false, 'must never mutate while loop header into infinite loop');
    assert.equal(mutants.some(m => m.line === 3), true);
  });

  test('REJECTS a fake bug-fix test that mocks or misses the fixed behavior (passes on base revert)', async () => {
    const repo = await initMiniRepo('serika-prove-fake-fix-');
    try {
      await writeFile(
        join(repo, 'calc.mjs'),
        'export function discount(price) {\n  if (price >= 100) return price - 10;\n  return price;\n}\n',
      );
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'base']);

      // Fix discount for VIP threshold 200 -> -30, but write a FAKE test that only checks price=50 (or a mock)!
      await writeFile(
        join(repo, 'calc.mjs'),
        'export function discount(price) {\n  if (price >= 200) return price - 30;\n  if (price >= 100) return price - 10;\n  return price;\n}\n',
      );
      await writeFile(
        join(repo, 'calc.test.mjs'),
        [
          'import assert from "node:assert/strict";',
          'import { test } from "node:test";',
          'import { discount } from "./calc.mjs";',
          'test("fake test only exercises untouched path", () => {',
          '  assert.equal(discount(50), 50);',
          '});',
        ].join('\n'),
      );

      const res = await proveTests({ repoRoot: repo, base: 'main' });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'FAKE_TEST_BASE_REVERT_PASSED');
      assert.match(res.message, /FAKE_TEST_DETECTED/);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test('REJECTS a fake new-function test that bypasses base-revert via new export but asserts nothing real (caught by AST mutation)', async () => {
    const repo = await initMiniRepo('serika-prove-fake-new-');
    try {
      await writeFile(join(repo, 'index.mjs'), 'export const version = 1;\n');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'base']);

      // Brand-new file & function: reverting it fails module load on base,
      // trying to trick a naive revert checker — while the test only checks `typeof` and calls it without asserting return value!
      await writeFile(
        join(repo, 'policy.mjs'),
        [
          'export function decideRoute(busy, urgent) {',
          '  if (busy && urgent) return "steer";',
          '  return "queue";',
          '}',
        ].join('\n'),
      );
      await writeFile(
        join(repo, 'policy.test.mjs'),
        [
          'import assert from "node:assert/strict";',
          'import { test } from "node:test";',
          'import { decideRoute } from "./policy.mjs";',
          'test("superficial fake test", () => {',
          '  decideRoute(true, true);',
          '  assert.equal(typeof decideRoute, "function");',
          '});',
        ].join('\n'),
      );

      const res = await proveTests({ repoRoot: repo, base: 'main' });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'FAKE_TEST_ALL_MUTANTS_SURVIVED');
      assert.match(res.message, /FAKE_TEST_DETECTED/);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test('PASSES a genuine test that locks both positive and negative branches of changed code', async () => {
    const repo = await initMiniRepo('serika-prove-real-');
    try {
      await writeFile(
        join(repo, 'guard.mjs'),
        'export function allowPath(path) {\n  return path.startsWith("/workspace/");\n}\n',
      );
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'base']);

      // Real security fix rejecting `..` traversal + real positive & adversarial negative assertions
      await writeFile(
        join(repo, 'guard.mjs'),
        [
          'export function allowPath(path) {',
          '  if (typeof path !== "string" || path.includes("..")) return false;',
          '  return path.startsWith("/workspace/");',
          '}',
        ].join('\n'),
      );
      await writeFile(
        join(repo, 'guard.test.mjs'),
        [
          'import assert from "node:assert/strict";',
          'import { test } from "node:test";',
          'import { allowPath } from "./guard.mjs";',
          'test("allows clean workspace path and rejects traversal or bad types", () => {',
          '  assert.equal(allowPath("/workspace/notes.md"), true);',
          '  assert.equal(allowPath("/workspace/../etc/passwd"), false);',
          '  assert.equal(allowPath(null), false);',
          '  assert.equal(allowPath("/etc/passwd"), false);',
          '});',
        ].join('\n'),
      );

      const res = await proveTests({ repoRoot: repo, base: 'main' });
      assert.equal(res.ok, true, res.message);
      assert.equal(res.baseRevertKilled, true);
      assert.equal(res.killed > 0, true);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test('CLI exits non-zero when business code changed without any test changes', async () => {
    const repo = await initMiniRepo('serika-prove-notest-');
    try {
      await writeFile(join(repo, 'a.mjs'), 'export const x = 1;\n');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'base']);

      await writeFile(join(repo, 'a.mjs'), 'export const x = 2;\n');
      const cli = spawnSync(
        process.execPath,
        ['--no-warnings', resolve(REPO_ROOT, 'scripts/test-prove.mjs'), '--repo', repo, '--base', 'main'],
        { encoding: 'utf8' },
      );
      assert.notEqual(cli.status, 0);
      assert.match(cli.stderr, /没有任何新增或修改的测试文件可供验真/);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

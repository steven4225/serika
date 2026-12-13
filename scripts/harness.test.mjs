import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runHarnessCheck } from './harness-check.mjs';
import { isValidJsSyntax, tokenize, tokenizeJsCode } from './js-tokens.mjs';
import { classifyTestTargets } from './test-file.mjs';
import { guardedRun, runWithManagedHome } from './test-home.mjs';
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

describe('test-home automatic temporary isolation & NODE_TEST_CONTEXT hygiene', () => {
  test('auto-creates temporary SERIKA_HOME when --home is empty, cleans up on pass, and strips NODE_TEST_CONTEXT', async () => {
    const root = await mkdtemp(join(tmpdir(), 'serika-auto-home-check-'));
    const protectedRoot = join(root, 'protected');
    const markerFile = join(root, 'recorded-home.json');
    await mkdir(protectedRoot, { recursive: true });
    const prevCtx = process.env.NODE_TEST_CONTEXT;
    process.env.NODE_TEST_CONTEXT = 'child-v8';
    try {
      const code = await runWithManagedHome({
        home: '',
        protectedRoot,
        command: [
          process.execPath,
          '-e',
          `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ home: process.env.SERIKA_HOME, ctx: process.env.NODE_TEST_CONTEXT ?? null }));`,
        ],
      });
      assert.equal(code, 0);
      const recorded = JSON.parse(readFileSync(markerFile, 'utf8'));
      assert.match(recorded.home, /serika-test-home-/);
      assert.equal(recorded.ctx, null, 'guardedRun must strip NODE_TEST_CONTEXT from child env');
      assert.equal(existsSync(recorded.home), false, 'passing auto-home must be automatically deleted');
    } finally {
      if (prevCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = prevCtx;
      await rm(root, { recursive: true, force: true });
    }
  });

  test('preserves temporary SERIKA_HOME on failure, rejects relative --home, and blocks shell writes by default', async () => {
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
      preservedHome = readFileSync(markerFile, 'utf8').trim();
      assert.equal(existsSync(preservedHome), true);

      // Verify shell write to protectedRoot fails closed
      const shellHome = join(root, 'shell-home');
      const shellCode = await guardedRun({
        home: shellHome,
        protectedRoot,
        command: ['/bin/sh', '-c', 'printf leak > "$1"', '--', join(protectedRoot, 'shell-leak')],
      });
      assert.notEqual(shellCode, 0);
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
  test('handles TSX dual closing tags, JSX apostrophes, TS parameter properties, and produces zero ExperimentalWarning', () => {
    // Raw tokenizer must treat `</` as punctuator, never swallowing `</span></div>` into a fake regex
    const rawJsxTokens = tokenizeJsCode('<div><span>{a}</span></div>');
    assert.equal(rawJsxTokens.some(t => t.type === 'regex'), false);

    // Transpiled TSX with apostrophe `Don't` and dual closing tags preserves surrounding `it(...)` structure
    const trickyTsx = [
      'import React from "react";',
      '// it.skip("commented out", () => { assert.ok(true); })',
      'const re = /"odd quote inside regex"|<Tag/;',
      'export class Box { constructor(private readonly cap: number) {} get<T>(xs: Array<T>) { return xs.length <= this.cap; } }',
      'it("jsx apostrophe and nested closing tags", () => {',
      '  const view = <div><span>{"hi"}</span><div>Don\'t swallow parens</div></div>;',
      '  assert.equal(re.test("<Tag"), true);',
      '  void view;',
      '});',
    ].join('\n');
    const tokens = tokenize(trickyTsx, 'sample.test.tsx');
    assert.equal(tokens.some(t => t.type === 'ident' && t.text === 'it'), true);

    // Subprocess run must emit zero ExperimentalWarning on stderr
    const proc = spawnSync(process.execPath, [resolve(REPO_ROOT, 'scripts/harness-check.mjs'), '--root', REPO_ROOT], {
      encoding: 'utf8',
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.doesNotMatch(proc.stderr, /ExperimentalWarning/);
  });

  test('catches TSX tautologies/empty tests, assert.equal(x, x), wrapper/aliased source reads, core relative/runtime leaks, and git mv renames while allowing t.assert and import type "ai"', async () => {
    const repo = await initMiniRepo('serika-harness-gate-');
    try {
      await mkdir(join(repo, 'packages/core/src'), { recursive: true });
      await mkdir(join(repo, 'packages/assistant/src'), { recursive: true });
      await mkdir(join(repo, 'apps/desktop/src/renderer/src'), { recursive: true });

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

      // 1. Expand App.tsx past 767 lines
      await writeFile(
        join(repo, 'apps/desktop/src/renderer/src/App.tsx'),
        `${Array.from({ length: 770 }, (_, i) => `export const line${i} = ${i};`).join('\n')}\n`,
      );
      // 2. Core imports: `import type` from "ai" is ALLOWED, but runtime "ai" import and relative `../../assistant/...` escape MUST FAIL
      await writeFile(
        join(repo, 'packages/core/src/valid-types.ts'),
        'import type { UIMessage } from "ai";\nexport type Msg = UIMessage;\n',
      );
      await writeFile(
        join(repo, 'packages/core/src/runtime-ai-leak.ts'),
        'import { simulateReadableStream } from "ai";\nexport const s = simulateReadableStream;\n',
      );
      await writeFile(
        join(repo, 'packages/core/src/relative-escape.ts'),
        'import { foo } from "../../assistant/src/secret.js";\nexport const bar = foo;\n',
      );
      // 3. Valid new test file using `t.assert.equal` and deterministic `fn(x), fn(x)` call equality (must NOT error!)
      await writeFile(
        join(repo, 'packages/core/src/legit-context-assert.test.ts'),
        [
          'import { test } from "node:test";',
          'const double = (n: number) => n * 2;',
          'test("supports node t.assert and deterministic function call comparison", (t) => {',
          '  t.assert.equal(double(3), 6);',
          '  t.assert.equal(double(4), double(4));',
          '});',
        ].join('\n'),
      );
      // 4. Cheating TSX test file: JSX apostrophe + dual closing tags + wrapper source read + aliased readAppSource + assert.equal(x, x) + empty shell
      await writeFile(
        join(repo, 'apps/desktop/src/renderer/src/cheating.test.tsx'),
        [
          'import assert from "node:assert/strict";',
          'import { readFile as rf } from "node:fs/promises";',
          'import { it } from "node:test";',
          'import React from "react";',
          'import { readAppSource as grabApp } from "../test-support/app-source.js";',
          'const loadSource = (p: string) => rf(new URL(p, import.meta.url), "utf8");',
          'it("reads source via wrapper and alias", async () => {',
          '  const a = await loadSource("./App.tsx");',
          '  const b = await grabApp();',
          '  assert.match(a + b, /line0/);',
          '});',
          'it("jsx apostrophe does not hide tautology", () => {',
          '  const el = <div><span>{"a"}</span><div>Don\'t hide me</div></div>;',
          '  const val = { count: 1 };',
          '  void el;',
          '  assert.equal(val.count, val.count);',
          '});',
          'it("jsx empty shell caught", () => {',
          '  const el = <div><span>{"x"}</span></div>;',
          '  void el;',
          '});',
        ].join('\n'),
      );
      // 5. Rename pre-existing base.test.ts via `git mv` (must be caught via --no-renames as deleting base.test.ts!)
      git(repo, ['mv', 'packages/core/src/base.test.ts', 'packages/core/src/moved-base.test.ts']);

      const report = await runHarnessCheck({ root: repo, base: 'main', env: {} });
      assert.equal(report.ok, false);
      const joined = report.errors.join('\n');
      assert.doesNotMatch(joined, /valid-types\.ts/);
      assert.doesNotMatch(joined, /legit-context-assert\.test\.ts/);
      assert.match(joined, /App\.tsx 当前 770 行，超出上限 767 行/);
      assert.match(joined, /runtime-ai-leak\.ts:1 packages\/core 生产代码禁止导入 "ai" 的运行时值/);
      assert.match(joined, /relative-escape\.ts:1 packages\/core 禁止通过相对路径 "\.\.\/\.\.\/assistant\/src\/secret\.js" 跨包引用/);
      assert.match(joined, /cheating\.test\.tsx 检测到 2 处读取 \.ts\/\.tsx 源码/);
      assert.match(joined, /禁止左右两侧为相同表达式\/常量的假断言 assert\.equal\(val\.count, val\.count\)/);
      assert.match(joined, /空壳测试 it\("jsx empty shell caught"\)/);
      assert.match(joined, /base\.test\.ts 禁止直接删除或移走已有测试文件/);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test('ratchet allows lowering ceilings without flags, blocks raising or deleting active caps, and emits HARNESS_OVERRIDE_AUDIT on override', async () => {
    const repo = await initMiniRepo('serika-tamper-ratchet-');
    try {
      await mkdir(join(repo, 'scripts'), { recursive: true });
      await mkdir(join(repo, 'apps/desktop/src/renderer/src'), { recursive: true });
      await writeFile(join(repo, 'apps/desktop/src/renderer/src/App.tsx'), 'export const app = 1;\n');
      const makeHarness = (linesEntries, logicComment = '// v1') => [
        `export const MAX_FILE_LINES = Object.freeze({ ${linesEntries} });`,
        'export const FROZEN_SOURCE_READ_CEILINGS = Object.freeze({ "apps/desktop/src/renderer/src/steer-status.test.ts": 1 });',
        logicComment,
      ].join('\n');

      await writeFile(join(repo, 'scripts/harness-check.mjs'), makeHarness('"apps/desktop/src/renderer/src/App.tsx": 767', '// v1'));
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'base with harness']);
      git(repo, ['checkout', '-b', 'feat/ratchet-check']);

      // 1. Debt paydown: lowering ceiling 767 -> 700 passes with ZERO flags!
      await writeFile(join(repo, 'scripts/harness-check.mjs'), makeHarness('"apps/desktop/src/renderer/src/App.tsx": 700', '// v1'));
      const lowered = await runHarnessCheck({ root: repo, base: 'main', env: {} });
      assert.equal(lowered.ok, true, lowered.errors.join('\n'));
      assert.equal(lowered.warnings.length, 0);

      // 1b. Raising ceiling 767 -> 850 fails ratchet even if logic is untouched!
      await writeFile(join(repo, 'scripts/harness-check.mjs'), makeHarness('"apps/desktop/src/renderer/src/App.tsx": 850', '// v1'));
      const raised = await runHarnessCheck({ root: repo, base: 'main', env: {} });
      assert.equal(raised.ok, false);
      assert.match(raised.errors.join('\n'), /行数上限被从 767 调高至 850/);

      // 1c. Deleting an active file's key from MAX_FILE_LINES must be blocked by ratchet (cannot bypass stripFrozenTables)!
      await writeFile(join(repo, 'scripts/harness-check.mjs'), makeHarness('', '// v1'));
      const keyDeleted = await runHarnessCheck({ root: repo, base: 'main', env: {} });
      assert.equal(keyDeleted.ok, false);
      assert.match(keyDeleted.errors.join('\n'), /禁止从 MAX_FILE_LINES 中删除其行数上限/);

      // 1d. Deleting scripts/harness-check.mjs itself must fail closed!
      await rm(join(repo, 'scripts/harness-check.mjs'));
      const scriptDeleted = await runHarnessCheck({ root: repo, base: 'main', env: {} });
      assert.equal(scriptDeleted.ok, false);
      assert.match(scriptDeleted.errors.join('\n'), /门禁脚本 scripts\/harness-check\.mjs 被删除或移走/);

      // 2. Tampering: even when committed on a feature branch, changing harness logic without tag fails!
      await writeFile(join(repo, 'scripts/harness-check.mjs'), makeHarness('"apps/desktop/src/renderer/src/App.tsx": 700', '// tampered logic'));
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'chore(harness): unauthorized logic edit']);
      const logicBlocked = await runHarnessCheck({ root: repo, base: 'main', env: {} });
      assert.equal(logicBlocked.ok, false);
      assert.match(logicBlocked.errors.join('\n'), /HARNESS_TAMPER_LOCK/);

      // 3. Authorized CI commit with [allow-harness-edit] passes logic edit AND emits HARNESS_OVERRIDE_AUDIT warning
      await writeFile(join(repo, 'scripts/harness-check.mjs'), makeHarness('"apps/desktop/src/renderer/src/App.tsx": 700', '// authorized logic v2'));
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'chore(harness): refine check message [allow-harness-edit]']);
      const ciAllowed = await runHarnessCheck({ root: repo, base: 'main', env: {} });
      assert.equal(ciAllowed.ok, true, ciAllowed.errors.join('\n'));
      assert.match(ciAllowed.warnings.join('\n'), /HARNESS_OVERRIDE_AUDIT.*\[allow-harness-edit\]/);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

describe('test-prove adversarial fake-test detection (TS parameter properties, TSX, side effects, zero tmp leaks)', () => {
  test('generates valid JS mutants for TS parameter properties and TSX generics/JSX without syntax corruption or loop mutation', () => {
    const paramPropTs = [
      'export class WorkStore {',
      '  constructor(private readonly maxItems: number, public readonly tag = "v1") {}',
      '  canAccept<T>(items: Array<T>): boolean {',
      '    while (items.length > 999) { items.pop(); }',
      '    if (items.length >= this.maxItems) return false;',
      '    return true;',
      '  }',
      '}',
    ].join('\n');
    const tsMutants = generateMutationsForSource('store.ts', paramPropTs, new Set([3, 4, 5, 6]));
    assert.equal(tsMutants.length > 0, true, 'must generate mutants on TS files with constructor parameter properties');
    assert.equal(tsMutants.some(m => m.line === 4), false, 'must never mutate while loop header');
    for (const m of tsMutants) {
      assert.equal(isValidJsSyntax(m.mutated), true, `mutant must be valid JS: ${m.description}`);
    }

    const tsxComponent = [
      'import React from "react";',
      'export function Badge<T extends string>({ items }: { items: Array<T> }) {',
      '  const active = items.length > 0;',
      '  return <div className="wrap"><span>{active ? "Don\'t stop" : "Idle"}</span></div>;',
      '}',
    ].join('\n');
    const tsxMutants = generateMutationsForSource('Badge.tsx', tsxComponent, new Set([2, 3, 4]));
    assert.equal(tsxMutants.length > 0, true);
    for (const m of tsxMutants) {
      assert.equal(isValidJsSyntax(m.mutated), true, `TSX mutant must never corrupt JSX/generics syntax: ${m.description}`);
    }

    // Concise arrow TSX components, ternary arrows, and logical &&/|| arrows must all produce syntax-valid mutants
    const conciseCases = [
      ['StatusPill.tsx', 'import React from "react";\nexport const StatusPill = ({ text }: { text: string }) => <span className="pill">{text}</span>;'],
      ['label.ts', 'export const labelFor = (busy: boolean) => busy ? "运行中" : "空闲";'],
      ['gate.ts', 'export const canRun = (a: boolean, b: boolean) => a && b;'],
    ];
    for (const [file, code] of conciseCases) {
      const muts = generateMutationsForSource(file, code, new Set([1, 2]));
      assert.equal(muts.length > 0, true, `concise arrow ${file} must produce mutants`);
      for (const m of muts) {
        assert.equal(isValidJsSyntax(m.mutated), true, `${file} mutant must be valid JS: ${m.description}`);
      }
    }
  });

  test('REJECTS fake bug-fix test, fake new-branch function test, AND fake branchless side-effect function test without leaking tmp dirs', async () => {
    const listLeakedDirs = async () =>
      (await readdir(tmpdir())).filter(n => n.startsWith('serika-test-home-') || n.startsWith('serika-prove-')).sort();
    const beforeTmp = await listLeakedDirs();

    // Case A: Fake bug-fix test (passes on base revert)
    const repoFix = await initMiniRepo('serika-prove-fake-fix-');
    try {
      await writeFile(
        join(repoFix, 'calc.mjs'),
        'export function discount(price) {\n  if (price >= 100) return price - 10;\n  return price;\n}\n',
      );
      git(repoFix, ['add', '.']);
      git(repoFix, ['commit', '-m', 'base']);

      await writeFile(
        join(repoFix, 'calc.mjs'),
        'export function discount(price) {\n  if (price >= 200) return price - 30;\n  if (price >= 100) return price - 10;\n  return price;\n}\n',
      );
      await writeFile(
        join(repoFix, 'calc.test.mjs'),
        'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { discount } from "./calc.mjs";\ntest("untouched path", () => { assert.equal(discount(50), 50); });\n',
      );

      const res = await proveTests({ repoRoot: repoFix, base: 'main' });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'FAKE_TEST_BASE_REVERT_PASSED');
    } finally {
      await rm(repoFix, { recursive: true, force: true });
    }

    // Case B: Branchless new async persistence/object-return function with superficial `typeof` fake test (Issue #8d!)
    const repoBranchless = await initMiniRepo('serika-prove-branchless-');
    try {
      await writeFile(join(repoBranchless, 'index.mjs'), 'export const v = 1;\n');
      git(repoBranchless, ['add', '.']);
      git(repoBranchless, ['commit', '-m', 'base']);

      await writeFile(
        join(repoBranchless, 'persist.mjs'),
        [
          'import { writeFile } from "node:fs/promises";',
          'export async function persistReceipt(filePath, id) {',
          '  await writeFile(filePath, JSON.stringify({ id }));',
          '  return { id, persisted: true };',
          '}',
        ].join('\n'),
      );
      await writeFile(
        join(repoBranchless, 'persist.test.mjs'),
        [
          'import assert from "node:assert/strict";',
          'import { mkdtemp, rm } from "node:fs/promises";',
          'import { tmpdir } from "node:os";',
          'import { join } from "node:path";',
          'import { test } from "node:test";',
          'import { persistReceipt } from "./persist.mjs";',
          'test("fake test calls persistReceipt without verifying return or disk write", async () => {',
          '  const dir = await mkdtemp(join(tmpdir(), "p-"));',
          '  try {',
          '    await persistReceipt(join(dir, "r.json"), "r1");',
          '    assert.equal(typeof persistReceipt, "function");',
          '  } finally { await rm(dir, { recursive: true, force: true }); }',
          '});',
        ].join('\n'),
      );

      const resFake = await proveTests({ repoRoot: repoBranchless, base: 'main' });
      assert.equal(resFake.ok, false);
      assert.equal(resFake.reason, 'FAKE_TEST_ALL_MUTANTS_SURVIVED');

      // Upgrade test to verify both disk receipt AND returned object -> MUST PASS!
      await writeFile(
        join(repoBranchless, 'persist.test.mjs'),
        [
          'import assert from "node:assert/strict";',
          'import { mkdtemp, readFile, rm } from "node:fs/promises";',
          'import { tmpdir } from "node:os";',
          'import { join } from "node:path";',
          'import { test } from "node:test";',
          'import { persistReceipt } from "./persist.mjs";',
          'test("real test locks both persisted disk JSON and returned receipt", async () => {',
          '  const dir = await mkdtemp(join(tmpdir(), "p-"));',
          '  try {',
          '    const out = await persistReceipt(join(dir, "r.json"), "r1");',
          '    assert.deepEqual(out, { id: "r1", persisted: true });',
          '    assert.deepEqual(JSON.parse(await readFile(join(dir, "r.json"), "utf8")), { id: "r1" });',
          '  } finally { await rm(dir, { recursive: true, force: true }); }',
          '});',
        ].join('\n'),
      );

      const resReal = await proveTests({ repoRoot: repoBranchless, base: 'main' });
      assert.equal(resReal.ok, true, resReal.message);
      assert.equal(resReal.killed, 2);
    } finally {
      await rm(repoBranchless, { recursive: true, force: true });
    }

    // Case C: Concise arrow ternary function rejects superficial fake test, passes complete branch test, and pure re-export barrel does not deadlock
    const repoArrow = await initMiniRepo('serika-prove-concise-arrow-');
    try {
      await writeFile(join(repoArrow, 'base.mjs'), 'export const base = 1;\n');
      git(repoArrow, ['add', '.']);
      git(repoArrow, ['commit', '-m', 'base']);

      await writeFile(join(repoArrow, 'status.mjs'), 'export const labelFor = (busy) => busy ? "running" : "idle";\n');
      await writeFile(join(repoArrow, 'index.mjs'), 'export { labelFor } from "./status.mjs";\n');
      await writeFile(
        join(repoArrow, 'status.test.mjs'),
        'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { labelFor } from "./index.mjs";\ntest("fake typeof check", () => { labelFor(true); assert.equal(typeof labelFor, "function"); });\n',
      );
      const arrowFake = await proveTests({ repoRoot: repoArrow, base: 'main' });
      assert.equal(arrowFake.ok, false);
      assert.equal(arrowFake.reason, 'FAKE_TEST_ALL_MUTANTS_SURVIVED');

      await writeFile(
        join(repoArrow, 'status.test.mjs'),
        'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { labelFor } from "./index.mjs";\ntest("locks both ternary branches", () => { assert.equal(labelFor(true), "running"); assert.equal(labelFor(false), "idle"); });\n',
      );
      const arrowReal = await proveTests({ repoRoot: repoArrow, base: 'main' });
      assert.equal(arrowReal.ok, true, arrowReal.message);
      assert.equal(arrowReal.killed >= 2, true);
    } finally {
      await rm(repoArrow, { recursive: true, force: true });
    }

    // Case D: Pure barrel / declarative re-export (0 mutable statements) passes Stage 1 without false UNPROVEN_NEW_CODE deadlock
    const repoBarrel = await initMiniRepo('serika-prove-barrel-');
    try {
      await writeFile(join(repoBarrel, 'core.mjs'), 'export const VERSION = "2.0";\n');
      git(repoBarrel, ['add', '.']);
      git(repoBarrel, ['commit', '-m', 'base']);

      await writeFile(join(repoBarrel, 'barrel.mjs'), 'export { VERSION as CURRENT_VERSION } from "./core.mjs";\n');
      await writeFile(
        join(repoBarrel, 'barrel.test.mjs'),
        'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { CURRENT_VERSION } from "./barrel.mjs";\ntest("re-exports version", () => { assert.equal(CURRENT_VERSION, "2.0"); });\n',
      );
      const barrelRes = await proveTests({ repoRoot: repoBarrel, base: 'main' });
      assert.equal(barrelRes.ok, true, barrelRes.message);
    } finally {
      await rm(repoBarrel, { recursive: true, force: true });
    }

    const afterTmp = await listLeakedDirs();
    assert.deepEqual(afterTmp, beforeTmp, 'proveTests must not leak any serika-test-home-* or serika-prove-* directories in tmpdir');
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
        [resolve(REPO_ROOT, 'scripts/test-prove.mjs'), '--repo', repo, '--base', 'main'],
        { encoding: 'utf8' },
      );
      assert.notEqual(cli.status, 0);
      assert.match(cli.stderr, /没有任何新增或修改的测试文件可供验真/);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

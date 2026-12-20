import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  assistantDataPaths,
  createAssistantController,
  createRuntimeApp,
  createTaskStore,
  identifyProject,
  readinessExitCode,
  selectProject,
} from "@serika/assistant";
import { createBuiltinSkill } from "@serika/assistant/testing";
import { resolveCliHome } from "./application-home.js";
import { parseTuiArgs } from "./cli-options.js";
import { checkTuiStartup } from "./startup-check.js";

const ENTRY = fileURLToPath(new URL("./index.js", import.meta.url));
const usage = { inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };

async function runCli(args: string[], stdinText: string, cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [ENTRY, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => { stdout += c; });
  child.stderr.setEncoding("utf8").on("data", (c: string) => { stderr += c; });
  child.stdin.end(stdinText);
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

async function directorySnapshot(root: string) {
  const entries = (await readdir(root, { recursive: true })).sort();
  const files = [];
  for (const entry of entries) {
    const path = join(root, entry);
    const info = await stat(path);
    if (info.isFile()) files.push({ path: entry, bytes: (await readFile(path)).toString("hex"), modifiedAt: info.mtimeMs });
  }
  return { entries, files };
}

describe("parseTuiArgs", () => {
  it("parses valid flag combinations and rejects missing, duplicate, unknown, or conflicting flags", () => {
    assert.deepEqual(
      parseTuiArgs(["--", "./transcript", "--thread", "demo", "--workspace", "./project", "--auto-consolidate", "--todoist"]),
      { directory: "./transcript", threadId: "demo", workspace: "./project", autoConsolidate: true, todoistEnabled: true },
    );
    assert.deepEqual(parseTuiArgs([]), {});
    assert.deepEqual(
      parseTuiArgs(["./transcript", "--thread", "daily-plan", "--config", "./runloom.json"]),
      { directory: "./transcript", threadId: "daily-plan", configPath: "./runloom.json" },
    );
    assert.deepEqual(parseTuiArgs(["--auto-consolidate"]), { autoConsolidate: true });

    for (const [args, pattern] of [
      [["--home"], /--home requires a directory/],
      [["--home", "a", "--home", "b"], /at most one --home/],
      [["--thread"], /--thread requires an id/],
      [["--workspace"], /--workspace requires a directory/],
      [["--workspace", "--thread", "demo"], /--workspace requires a directory/],
      [["--workspace", "a", "--workspace", "b"], /at most one --workspace/],
      [["--config"], /--config requires a file path/],
      [["--config", "--thread", "demo"], /--config requires a file path/],
      [["--config", "a.json", "--config", "b.json"], /at most one --config/],
      [["--unknown"], /Unknown TUI option: --unknown/],
      [["one", "two"], /at most one transcript directory/],
      [["--config", "r.json", "--workspace", "p"], /--config cannot be combined with --workspace/],
      [["--config", "r.json", "--todoist"], /--config cannot be combined with --todoist/],
      [["--config", "r.json", "--auto-consolidate"], /--config cannot be combined with --auto-consolidate/],
    ] as const) {
      assert.throws(() => parseTuiArgs(args), pattern);
    }
  });
});

describe("static TUI startup check (--check)", () => {
  it("validates automation skills/hooks and Computer/config/identity checks without mutating disk", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "runloom-automation-check-"));
    try {
      const workspace = join(cwd, "workspace");
      const skillDir = join(cwd, "trusted-skill");
      const config = join(cwd, "config.json");
      const manifest = { version: 1, id: "brief", description: "Text brief", kind: "text" as const };
      const instructions = "Summarize only the supplied input.";
      await Promise.all([mkdir(workspace), mkdir(skillDir)]);
      await writeFile(join(skillDir, "skill.json"), JSON.stringify(manifest));
      await writeFile(join(skillDir, "SKILL.md"), instructions);
      await writeFile(join(workspace, "sentinel.txt"), "existing");
      const hash = createBuiltinSkill({ ...manifest, instructions }).hash;
      const baseReg = { id: manifest.id, directory: skillDir, expectedHash: hash };
      const writeCfg = (automation: unknown) =>
        writeFile(
          config,
          JSON.stringify({
            version: 2,
            authorizedDirectories: [{ path: workspace, access: "readwrite" }],
            modules: { memory: { enabled: true, autoConsolidate: true }, checkpoint: { enabled: true }, task: { enabled: true } },
            automation,
          }),
        );

      for (const [scenario, expected] of [
        ["unknown-hook", /Unknown hook skill not-registered/],
        ["missing-package", /Cannot load Skill brief.*ENOENT/],
        ["wrong-hash", /Skill hash mismatch/],
      ] as const) {
        const reg =
          scenario === "missing-package"
            ? { ...baseReg, directory: join(cwd, "missing-package") }
            : scenario === "wrong-hash"
              ? { ...baseReg, expectedHash: (hash[0] === "0" ? "1" : "0") + hash.slice(1) }
              : baseReg;
        await writeCfg({
          skills: [reg],
          hooks: scenario === "unknown-hook" ? [{ id: "h1", event: "primary.completed", handler: { type: "skill", id: "not-registered" } }] : [],
        });
        const before = await directorySnapshot(cwd);
        const snap = await checkTuiStartup(["--home", join(cwd, "home"), "transcripts", "--thread", "personal", "--config", config], { cwd, env: {} });
        assert.equal(readinessExitCode(snap), 1);
        assert.match(snap.checks.find((c) => c.id === "config" && c.blocking)!.message, expected);
        assert.deepEqual(await directorySnapshot(cwd), before);
      }

      await writeCfg({ skills: [baseReg], hooks: [] });
      const beforeOk = await directorySnapshot(cwd);
      const okSnap = await checkTuiStartup(["--home", join(cwd, "home"), "missing-transcripts", "--thread", "personal", "--config", config], { cwd, env: {} });
      assert.equal(readinessExitCode(okSnap), 0);
      assert.match(okSnap.checks.find((c) => c.id === "automation")!.message, /2 registered Skills; 0 enabled Hook rules/);
      assert.match(okSnap.checks.find((c) => c.id === "data-locations")!.message, /memory\.json.*checkpoint\.json.*tasks\.json/s);
      assert.equal(okSnap.model.connectivity, "not_checked");
      assert.deepEqual(await directorySnapshot(cwd), beforeOk);

      // Default home, invalid JSON config + missing credential, and file-as-transcript-dir checks
      const emptyDir = await mkdtemp(join(tmpdir(), "runloom-check-empty-"));
      try {
        const homeSnap = await checkTuiStartup(["--home", join(emptyDir, "home")], { cwd: emptyDir, env: {}, now: new Date("2026-01-01T00:00:00Z") });
        assert.equal(readinessExitCode(homeSnap), 0);
        assert.equal(homeSnap.identity.transcriptDirectory, join(await realpath(emptyDir), "home/transcripts"));
        assert.deepEqual(await readdir(emptyDir), []);

        const badCfg = join(emptyDir, "bad.json");
        await writeFile(badCfg, "{not json}");
        const badSnap = await checkTuiStartup(["--home", join(emptyDir, "home"), "--config", badCfg], {
          cwd: emptyDir,
          env: { RUNLOOM_MODEL: "deepseek", DEEPSEEK_API_KEY: " " },
        });
        assert.equal(readinessExitCode(badSnap), 1);
        assert.equal(badSnap.model.credential, "missing");
        assert.equal(JSON.stringify(badSnap).includes("{not json}"), false);

        await writeFile(join(emptyDir, "file-tx"), "x");
        const txSnap = await checkTuiStartup(["--home", join(emptyDir, "home"), "file-tx", "--thread", "t"], { cwd: emptyDir, env: {} });
        assert.equal(readinessExitCode(txSnap), 1);
        assert.ok(txSnap.checks.some((c) => c.id === "transcript-directory" && c.blocking));
      } finally {
        await rm(emptyDir, { recursive: true, force: true });
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("checks Computer config without launching the configured executable", { skip: process.platform !== "darwin" }, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "runloom-computer-check-"));
    try {
      const executable = join(cwd, "driver");
      await writeFile(executable, "never launched");
      const config = join(cwd, "config.json");
      await writeFile(config, JSON.stringify({ version: 2, modules: { computer: { enabled: true, executable, allowedBundleIds: ["com.apple.TextEdit"] } } }));
      const snapshot = await checkTuiStartup(["--home", join(cwd, "home"), "--config", config], { cwd, env: {} });
      assert.equal(readinessExitCode(snapshot), 0);
      assert.match(snapshot.checks.find((c) => c.id === "computer")!.message, /does not launch/);
      assert.deepEqual((await readdir(cwd)).sort(), ["config.json", "driver"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("CLI home isolation and real CLI entry execution", () => {
  it("enforces home precedence, isolates memory/tasks/transcripts across homes without legacy .runloom fallback", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-home-")));
    const controllers: ReturnType<typeof createAssistantController>[] = [];
    try {
      const env = { SERIKA_HOME: join(root, "env-home") };
      assert.equal((await resolveCliHome(parseTuiArgs(["--home", "flag"]), { cwd: root, env, userHome: root, initialize: false })).dataDirectory, join(root, "flag/data"));
      assert.equal((await resolveCliHome({}, { cwd: root, env, userHome: root, initialize: false })).dataDirectory, join(root, "env-home/data"));
      assert.equal((await resolveCliHome({}, { cwd: root, env: {}, userHome: root, initialize: false })).dataDirectory, join(root, ".serika/data"));
      await assert.rejects(resolveCliHome({ home: " " }, { cwd: root, env, initialize: true }), /non-empty/);

      const quote = "我喝咖啡不加糖";
      const initHome = (name: string) => resolveCliHome(parseTuiArgs(["--home", join(root, name), "--thread", "same"]), { cwd: root, env: {}, initialize: true });
      const first = await initHome("first");
      const second = await initHome("second");
      await mkdir(join(root, ".runloom"));
      await writeFile(join(root, ".runloom/memory.json"), "legacy data must stay untouched");

      const openHome = async (args: typeof first, save: boolean) => {
        let calls = 0;
        const prompts: string[] = [];
        const model = new MockLanguageModelV3({
          doStream: async (req) => {
            prompts.push(JSON.stringify(req.prompt));
            const toolName = save && calls < 2 ? ["memory_write", "task_create"][calls] : undefined;
            calls++;
            const input =
              toolName === "memory_write"
                ? { operation: "add", scope: "user", text: quote, category: "preference", sourceQuote: quote, identity: { subject: "user", attribute: "coffee", value: "不加糖" } }
                : { prompt: "提醒喝水", runAt: "2099-01-01T09:00:00+08:00" };
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: "stream-start", warnings: [] },
                  ...(toolName
                    ? [{ type: "tool-call" as const, toolCallId: `c-${calls}`, toolName, input: JSON.stringify(input) }]
                    : [{ type: "text-start" as const, id: "a" }, { type: "text-delta" as const, id: "a", delta: "收到" }, { type: "text-end" as const, id: "a" }]),
                  { type: "finish", finishReason: { unified: toolName ? "tool-calls" : "stop", raw: undefined }, usage },
                ],
              }),
            };
          },
        });
        const { directory, home: _h, ...assistant } = args;
        const app = await createRuntimeApp({ directory: directory!, assistant, modelAlias: "offline", model, output: new PassThrough().resume(), cwd: root, env: {} });
        const controller = createAssistantController(app);
        controllers.push(controller);
        app.toolConfirmation!.subscribePending((p) => { if (p) app.toolConfirmation!.resolveApproval({ approvalId: p.approvalId, decision: "allow" }); });
        const run = async (text: string) => {
          const settled = new Promise<void>((r) => { const stop = controller.subscribe((e) => { if (e.type === "state" && e.state.kind === "idle") { stop(); r(); } }); });
          assert.equal((await controller.run(text)).ok, true);
          await settled;
        };
        return { app, controller, run, prompts };
      };

      const a = await openHome(first, true);
      const b = await openHome(second, false);
      await a.run(`${quote}，请记住；并提醒喝水`);
      const memA = await a.app.memoryStore!.readV7!();
      assert.ok(memA.ok && memA.value.entries[0]?.text === quote);
      const tasksA = await createTaskStore(assistantDataPaths(first.dataDirectory!).tasks).list();
      assert.ok(tasksA.ok && tasksA.value.tasks.length === 1);
      const memB = await b.app.memoryStore!.readV7!();
      assert.ok(memB.ok && memB.value.entries.length === 0);
      assert.equal(await readFile(join(root, ".runloom/memory.json"), "utf8"), "legacy data must stay untouched");

      await a.controller.shutdown();
      const reopened = await openHome(await initHome("first"), false);
      await reopened.run("继续");
      assert.ok(reopened.prompts[0]!.includes(quote));
    } finally {
      for (const c of controllers.reverse()) await c.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("spawns the CLI entry for --check, project preservation, /permissions, /authorize-web, and /modules", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "runloom-cli-entry-")));
    try {
      const home = join(root, "chosen");
      const { BRAVE_SEARCH_API_KEY: _b, EXA_API_KEY: _e, TODOIST_API_TOKEN: _t, ...cleanEnv } = process.env;
      const baseEnv = { ...cleanEnv, SERIKA_HOME: join(root, "not-selected"), RUNLOOM_MODEL: "mock" };
      const checked = spawnSync(process.execPath, [ENTRY, "--check", "--home", home], { cwd: root, env: baseEnv, encoding: "utf8" });
      assert.equal(checked.status, 0, checked.stderr);
      assert.deepEqual(await readdir(root), []);

      const launched = spawnSync(process.execPath, [ENTRY, "--tui", "--home", home, "--thread", "cli"], { cwd: root, env: baseEnv, input: "/exit\n", encoding: "utf8" });
      assert.equal(launched.status, 0, launched.stderr);
      assert.deepEqual(await readdir(root), ["chosen"]);

      const personal = join(root, "personal");
      const other = join(root, "other");
      await Promise.all([mkdir(personal), mkdir(other)]);
      await selectProject({ dataDirectory: join(home, "data"), directory: personal });
      const regPath = join(home, "data/projects.json");
      const beforeReg = await readFile(regPath, "utf8");
      assert.equal(spawnSync(process.execPath, [ENTRY, "--tui", "--home", home], { cwd: other, env: baseEnv, input: "/exit\n", encoding: "utf8" }).status, 0);
      assert.equal(await readFile(regPath, "utf8"), beforeReg);
      assert.deepEqual(await selectProject({ dataDirectory: join(home, "data") }), await identifyProject(personal));

      const cfgDir = join(root, "cfg");
      const ws = join(cfgDir, "workspace");
      await mkdir(ws, { recursive: true });
      const writeCfg = async (name: string, val: unknown) => {
        const p = join(cfgDir, name);
        await writeFile(p, JSON.stringify(val));
        return p;
      };

      const permCfg = await writeCfg("perm.json", {
        version: 2,
        authorizedDirectories: [{ path: ws, access: "readwrite" }],
        modules: { "read-file": { enabled: true } },
        fileAuthorizations: [{ tools: ["read_file"], allowedPaths: ["docs"] }],
      });
      const permRes = await runCli(["--tui", "--home", join(root, "h1"), "--config", permCfg], "/permissions\n", root, baseEnv);
      assert.equal(permRes.code, 0, permRes.stderr);
      assert.match(permRes.stdout, /Web module: disabled/);
      assert.match(permRes.stdout, /持久文件授权: 1 条\n- 1: tools=read_file paths=docs/);
      await assert.rejects(stat(join(root, "not-selected")), { code: "ENOENT" });

      const webCfg = await writeCfg("web.json", { version: 2, modules: { web: { enabled: true, search: { enabled: true } } } });
      const webRes = await runCli(["--tui", "--home", join(root, "h2"), "--config", webCfg], "/authorize-web https://example.com\n/permissions\n/modules\n", root, baseEnv);
      assert.equal(webRes.code, 0, webRes.stderr);
      assert.match(webRes.stdout, /\[authorize-web\] 已为下一次 Run 授权 web_fetch/);
      assert.match(webRes.stdout, /web_search: enabled \(Exa MCP, no key\)/);

      const emptyCfg = await writeCfg("empty.json", { version: 2, modules: {} });
      const emptyRes = await runCli(["--tui", "--home", join(root, "h3"), "--config", emptyCfg], "/modules\n", root, baseEnv);
      assert.equal(emptyRes.code, 0, emptyRes.stderr);
      for (const expected of ["Workspace: 未配置", "pomodoro: disabled", "read-file: disabled", "memory: disabled", "task: disabled", "todoist: disabled", "shell: disabled", "web: disabled", "Todoist token: missing"]) {
        assert.ok(emptyRes.stdout.includes(expected), expected);
      }
      assert.doesNotMatch(emptyRes.stdout, /TODOIST_API_TOKEN/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

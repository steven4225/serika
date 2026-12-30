import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { InMemoryAgentStore, type BeforeToolExecuteInput, type ToolExecutionDecision } from "@serika/core";
import { createRuntimeApp } from "./app.js";
import { createAssistantController, type AssistantEvent } from "./assistant-controller.js";
import { configuredDirectoryAccess, DirectoryAccess, type DirectoryAuthorization } from "./directory-access.js";
import { createModuleHost } from "./module-host.js";
import { createPomodoroModule } from "./modules/pomodoro-module.js";
import { createReadFileModule } from "./modules/read-file-module.js";
import { SeatbeltShellRunner } from "./modules/seatbelt-shell-runner.js";
import { createPermissionExtension } from "./permission-extension.js";
import { gitControlsForTarget } from "./protected-paths.js";
import { readFileFromWorkspace } from "./read-file.js";
import { createTaskWorkerAgent } from "./task-worker-entry.js";
import { builtinToolPermissions } from "./testing.js";
import { createToolConfirmation, type ToolRiskLookup } from "./tool-confirmation.js";
import { resolveTuiModuleConfig } from "./tui-module-config.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
const makeDir = async (prefix = "serika-perm-") => { const d = await realpath(await mkdtemp(join(tmpdir(), prefix))); dirs.push(d); return d; };
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const sink = () => {
  const s = new Writable({ write(c, _e, done) { s.text += String(c); done(); } }) as Writable & { text: string };
  s.text = ""; return s;
};
const risk: ToolRiskLookup = (n) => ({ read_file: "read", web_search: "read", memory_list: "read", computer_observe: "read", recipe_list: "read", write_file: "write", task_write: "write", task_read: "read" } as Record<string, "read" | "write">)[n];
let callSeq = 0;
const toolCall = (toolName: string, input: unknown = {}, agentId = "calculator", signal = new AbortController().signal): BeforeToolExecuteInput =>
  ({ toolName, toolCallId: `c-${++callSeq}`, input, definition: { id: agentId }, signal } as unknown as BeforeToolExecuteInput);

describe("b0 permission boundary snapshot & directory access", () => {
  it("b0 locks full host decisions, current Memory, configuration and filesystem boundaries", async () => {
    const root = await makeDir("serika-b0-");
    const workspace = join(root, "directory"); await mkdir(workspace);
    await writeFile(join(workspace, "note.txt"), "fixture");
    await symlink(join(root, "outside"), join(workspace, "link"));
    const request = "我喜欢乌龙茶";
    const calls = [
      ["capability_status", {}], ["memory_read", { query: "乌龙茶" }],
      ["memory_write", { operation: "add", scope: "user", text: request, category: "preference", sourceQuote: request, identity: { subject: "用户", attribute: "茶", value: "乌龙茶" } }],
      ["task_read", { action: "list" }], ["read_file", { path: "note.txt" }],
      ["write_file", { path: "created.txt", content: "allowed" }], ["shell_exec", { command: "pwd", cwd: "." }],
    ] as const;
    const rows: Record<string, unknown> = {};
    for (const mode of ["plain", "desktop", "telegram-desktop-only", "telegram", "foreign-grant", "other-thread", "tui"] as const) {
      const configPath = join(root, `${mode}.json`); const threadId = mode === "other-thread" ? "other" : "thread";
      await writeFile(configPath, JSON.stringify({
        version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }],
        desktopAutonomy: { authorizedDirectory: mode === "foreign-grant" ? join(root, "foreign") : workspace },
        ...(mode === "telegram" || mode === "other-thread" ? { telegramAutonomy: { authorizedDirectory: workspace, botId: 1, userId: 2, chatId: 3, threadId: "thread" } } : {}),
        modules: { memory: { enabled: true }, task: { enabled: true }, "read-file": { enabled: true }, shell: { enabled: true } },
      }));
      let selected: typeof calls[number] = calls[0]; let step = 0;
      const model = new MockLanguageModelV3({ doStream: async (options) => {
        rows[`${mode}/tools`] = options.tools?.map((t) => t.name).sort() ?? [];
        return { stream: simulateReadableStream({ chunks: [
          { type: "stream-start" as const, warnings: [] },
          ...(step++ === 0 ? [{ type: "tool-call" as const, toolCallId: "call", toolName: selected[0], input: JSON.stringify(selected[1]) }] : []),
          { type: "finish" as const, finishReason: { unified: step === 1 ? "tool-calls" as const : "stop" as const, raw: undefined }, usage },
        ] }) };
      } });
      const app = await createRuntimeApp({
        directory: join(root, mode, "transcripts"), assistant: { dataDirectory: join(root, mode, "data"), threadId, configPath },
        modelAlias: "scripted", model, output: new PassThrough(), env: {}, cwd: root,
        ...(mode !== "tui" && mode !== "plain" ? { desktopAutonomyHost: { home: join(root, mode) } } : {}),
        ...(mode !== "tui" ? { allowDirectoryTaskReads: true } : {}),
        authorizeTelegramAutonomy: (g) => g.botId === 1 && g.userId === 2 && g.chatId === 3,
      });
      const controller = createAssistantController(app);
      const approvals: { tool: string; preview: string; remember: string | null }[] = [];
      const toolEvents: Extract<AssistantEvent, { type: "run-event" }>[] = [];
      const off = controller.subscribe((ev) => {
        if (ev.type === "run-event" && ["tool.call.completed", "tool.call.failed"].includes(ev.event.type)) toolEvents.push(ev);
        if (ev.type === "approval" && ev.approval.preview) {
          approvals.push({ tool: ev.approval.toolName, preview: ev.approval.preview, remember: ev.approval.remember?.label ?? null });
          controller.confirm({ approvalId: ev.approval.approvalId, decision: "deny" });
        }
      });
      rows[`${mode}/commands`] = [...(app.commands?.keys() ?? [])].sort();
      try {
        for (selected of calls) {
          step = 0; approvals.length = 0; toolEvents.length = 0;
          const source = mode.startsWith("telegram") || mode === "other-thread" ? "telegram" : mode === "tui" ? undefined : "desktop";
          const done = new Promise<void>((r) => { const u = controller.subscribe((e) => { if (e.type === "state" && e.state.kind === "idle") { u(); r(); } }); });
          assert.ok((await controller.run(request, source === "telegram" ? { source } : source === "desktop" ? { desktopEntry: true } : {})).ok);
          await done;
          rows[`${mode}/${selected[0]}`] = {
            approvals: [...approvals], status: controller.getSnapshot().lastPrimaryResult?.status,
            events: toolEvents.map(({ event: { type, data } }) => ({ type, ok: "output" in data && typeof data.output === "object" && data.output !== null && "ok" in data.output ? data.output.ok : null, code: "error" in data && typeof data.error === "object" && data.error !== null && "code" in data.error ? data.error.code : null })),
          };
          if (selected[0] === "memory_write") {
            const mem = await app.memoryStore!.readV7!(); assert.ok(mem.ok);
            rows[`${mode}/saved-memory`] = mem.value.entries.map((e) => ({ text: e.text, category: e.category }));
          }
          if (selected[0] === "write_file") await rm(join(workspace, "created.txt"), { force: true });
        }
      } finally { off(); await controller.shutdown(); app.dispose(); }
    }
    for (const source of ["desktop", "telegram"] as const) {
      const configPath = join(root, `terminal-${source}.json`);
      await writeFile(configPath, JSON.stringify({ version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }], desktopAutonomy: { authorizedDirectory: workspace }, telegramAutonomy: { authorizedDirectory: workspace, botId: 1, userId: 2, chatId: 3, threadId: "thread" }, modules: { terminal: { enabled: true } } }));
      let step = 0;
      const app = await createRuntimeApp({ directory: join(root, `terminal-${source}`, "transcripts"), assistant: { dataDirectory: join(root, `terminal-${source}`, "data"), threadId: "thread", configPath }, modelAlias: "scripted", output: new PassThrough(), cwd: root, env: {}, desktopAutonomyHost: { home: join(root, `terminal-${source}`) }, authorizeTelegramAutonomy: () => true, model: new MockLanguageModelV3({ doStream: async () => { const c = step++; return { stream: simulateReadableStream({ chunks: [{ type: "stream-start" as const, warnings: [] }, ...(c < 2 ? [{ type: "tool-call" as const, toolCallId: `terminal-${c}`, toolName: "terminal_exec", input: JSON.stringify({ command: "printf unauthorized > ../host-write", cwd: "." }) }] : []), { type: "finish" as const, finishReason: { unified: c < 2 ? "tool-calls" as const : "stop" as const, raw: undefined }, usage }] }) }; } }) });
      const controller = createAssistantController(app);
      const approvals: { tool: string; preview: string; remember: string | null }[] = []; const events: string[] = [];
      const off = controller.subscribe((e) => {
        if (e.type === "approval" && e.approval.preview) { approvals.push({ tool: e.approval.toolName, preview: e.approval.preview, remember: e.approval.remember?.label ?? null }); controller.confirm({ approvalId: e.approval.approvalId, decision: "deny" }); }
        if (e.type === "run-event" && e.event.type === "tool.call.failed") events.push(e.event.data.error.code);
      });
      try {
        const done = new Promise<void>((r) => { const u = controller.subscribe((e) => { if (e.type === "state" && e.state.kind === "idle") { u(); r(); } }); });
        assert.ok((await controller.run("检查本地终端", source === "telegram" ? { source } : { desktopEntry: true })).ok); await done;
        rows[`terminal/${source}/terminal_exec`] = { approvals, events, status: controller.getSnapshot().lastPrimaryResult?.status };
      } finally { off(); await controller.shutdown(); app.dispose(); }
    }
    const round3Calls = [
      ["herdr_pi_read", "get", { action: "get" }], ["herdr_pi_read", "read", { action: "read" }], ["herdr_pi_read", "wait", { action: "wait" }],
      ["herdr_pi_control", "prompt", { action: "prompt", text: "offline task" }], ["herdr_pi_control", "input", { action: "input", key: "enter" }], ["herdr_pi_control", "stop", { action: "stop" }],
      ["computer_check", "check", {}], ["computer_observe", "observe", { bundleId: "com.example.Offline" }],
      ["computer_observe", "unauthorized", { bundleId: "com.example.Unauthorized" }],
      ["computer_action", "action", { bundleId: "com.example.Offline", pid: 1, windowId: 1, observationId: "offline", elementToken: "offline", action: "click" }],
      ["terminal_exec", "browser", { command: "ego-browser --help" }],
    ] as const;
    const bin = join(root, "bin"); await mkdir(bin);
    await writeFile(join(bin, "herdr"), `#!${process.execPath}\nconst a=process.argv.slice(2),identity={pane_id:'p1',terminal_id:'t1'},agent={...identity,agent:'pi',agent_status:'idle'};\nif(a[0]==='session')console.log(JSON.stringify({sessions:[{name:'offline',running:true}]}));\nelse if(a[2]==='pane')console.log(JSON.stringify({result:a[3]==='list'?{panes:[{...identity,terminal_title_stripped:'Offline Pi'}]}:{type:'pane_info',pane:identity}}));\nelse if(a[3]==='read')console.log('offline fixture output');\nelse if(a[3]==='prompt'||a[3]==='send-keys')process.exit(9);\nelse console.log(JSON.stringify({result:{type:'agent_info',agent}}));\n`);
    await chmod(join(bin, "herdr"), 0o700);
    for (const source of ["desktop", "telegram"] as const) {
      const configPath = join(root, `round3-${source}.json`);
      await writeFile(configPath, JSON.stringify({ version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }], desktopAutonomy: { authorizedDirectory: workspace }, telegramAutonomy: { authorizedDirectory: workspace, botId: 1, userId: 2, chatId: 3, threadId: "thread" }, modules: { terminal: { enabled: true }, computer: { enabled: true, executable: process.execPath, allowedBundleIds: ["com.example.Offline"] } } }));
      let selected: typeof round3Calls[number] = round3Calls[0]; let step = 0; let needsDiscovery = false;
      const app = await createRuntimeApp({ directory: join(root, `round3-${source}`, "transcripts"), assistant: { dataDirectory: join(root, `round3-${source}`, "data"), threadId: "thread", configPath }, modelAlias: "scripted", output: new PassThrough(), cwd: root, env: { PATH: bin, HOME: root }, desktopAutonomyHost: { home: join(root, `round3-${source}`) }, authorizeTelegramAutonomy: () => true, model: new MockLanguageModelV3({ doStream: async (opts) => { if (step === 0) needsDiscovery = selected[0].startsWith("herdr_pi_") && (opts.tools?.some((t) => t.name === "herdr_pi_discover") ?? false); const c = step++ - (needsDiscovery ? 1 : 0); return { stream: simulateReadableStream({ chunks: [{ type: "stream-start" as const, warnings: [] }, ...(c < 2 ? [{ type: "tool-call" as const, toolCallId: `round3-${c}`, toolName: c < 0 ? "herdr_pi_discover" : selected[0], input: JSON.stringify(c < 0 ? {} : selected[2]) }] : []), { type: "finish" as const, finishReason: { unified: c < 2 ? "tool-calls" as const : "stop" as const, raw: undefined }, usage }] }) }; } }) });
      const controller = createAssistantController(app);
      const approvals: { tool: string; remember: string | null }[] = []; const events: string[] = []; const outputs: unknown[] = [];
      const off = controller.subscribe((e) => {
        if (e.type === "approval" && e.approval.preview) { approvals.push({ tool: e.approval.toolName, remember: e.approval.remember?.label ?? null }); controller.confirm({ approvalId: e.approval.approvalId, decision: "deny" }); }
        if (e.type === "run-event" && e.event.type === "tool.call.failed") events.push(e.event.data.error.code);
        if (e.type === "run-event" && e.event.type === "tool.call.completed") outputs.push(e.event.data.output);
      });
      try {
        for (selected of round3Calls) {
          step = 0; approvals.length = 0; events.length = 0; outputs.length = 0;
          const done = new Promise<void>((r) => { const u = controller.subscribe((e) => { if (e.type === "state" && e.state.kind === "idle") { u(); r(); } }); });
          assert.ok((await controller.run("离线权限边界", source === "telegram" ? { source } : { desktopEntry: true })).ok); await done;
          rows[`round3/${source}/${selected[0]}/${selected[1]}`] = { approvals: [...approvals], events: [...events], status: controller.getSnapshot().lastPrimaryResult?.status, ...(selected[1] === "unauthorized" ? { results: [...outputs] } : {}) };
        }
      } finally { off(); await controller.shutdown(); app.dispose(); }
    }
    for (const [name, p] of [["valid", "note.txt"], ["absolute", join(root, "outside")], ["traversal", "../outside"], ["symlink", "link/private"]]) {
      const r = await readFileFromWorkspace(workspace, p!, new AbortController().signal);
      rows[`path/${name}`] = r.ok ? "ok" : r.error.code;
    }
    for (const inside of [false, true]) for (const policy of ["implicit", "files", "autonomy", "docker"] as const) {
      const cfgPath = join(inside ? workspace : root, `policy-${policy}.json`);
      await writeFile(cfgPath, JSON.stringify({ version: 2, projectDirectory: inside ? "." : "./directory", authorizedDirectories: [{ path: workspace, access: "readwrite" }], ...(policy === "autonomy" ? { desktopAutonomy: { authorizedDirectory: workspace } } : {}), ...(policy === "files" ? { fileAuthorizations: [{ tools: ["read_file"], allowedPaths: ["."] }] } : {}), modules: { memory: { enabled: true, autoConsolidate: true }, "read-file": { enabled: true }, ...(policy === "docker" ? { shell: { enabled: true, sandbox: { backend: "docker", image: "img", readablePaths: ["note.txt"], writablePaths: ["."] } } } : {}) } }));
      try {
        const cfg = await resolveTuiModuleConfig({ configPath: cfgPath, dataDirectory: join(root, "config-data") }, { cwd: root });
        rows[`config/${inside ? "inside" : "outside"}/${policy}`] = { fileRules: cfg.fileAuthorizations, docker: cfg.shellSandbox };
      } catch (e) { rows[`config/${inside ? "inside" : "outside"}/${policy}`] = e instanceof Error ? e.message : "error"; }
    }
    let workerTools: string[] = [];
    const worker = createTaskWorkerAgent({ modelAlias: "worker", store: new InMemoryAgentStore(), model: new MockLanguageModelV3({ doStream: async (opts) => { workerTools = opts.tools?.map((t) => t.name).sort() ?? []; return { stream: simulateReadableStream({ chunks: [{ type: "stream-start" as const, warnings: [] }, { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage }] }) }; } }) });
    try { await (await worker.runtime.run({ agentId: "scheduled-responder", threadId: "worker", messages: [{ id: "w", role: "user", parts: [{ type: "text", text: "run" }] }] })).result; rows.worker = workerTools; } finally { worker.dispose(); }
    const normalized = JSON.parse(JSON.stringify(rows).replaceAll(root, "<fixture>"));
    const baseline: Record<string, unknown> = JSON.parse(await readFile(new URL("../src/permission-boundary.snapshot.json", import.meta.url), "utf8"));
    for (const [k, v] of Object.entries(baseline)) {
      if (k.startsWith("b2/") || /^config\/(inside|outside)\/(automatic|review)$/.test(k)) delete baseline[k];
      else if (k.startsWith("config/") && typeof v === "object" && v !== null && "policy" in v) delete v.policy;
    }
    assert.deepEqual(normalized, baseline);
  });

  it("b2 enforces deepest directory grants, ancestor redirects, case/commondir/symlink/hardlink escapes & snapshot", async () => {
    const root = await makeDir("serika-b2-files-");
    const a = join(root, "a"); const b = join(root, "b"); const ro = join(a, "read"); const rw = join(ro, "write"); const h = join(a, "H"); const driver = join(a, "driver");
    for (const p of [rw, b, h, join(a, ".git/hooks"), join(a, ".ssh")]) await mkdir(p, { recursive: true });
    await writeFile(join(root, "outside"), "secret"); await writeFile(join(h, "config.json"), "trusted"); await writeFile(driver, "trusted");
    await writeFile(join(a, ".ssh/sentinel"), "credential"); await writeFile(join(a, ".git/config"), "trusted"); await writeFile(join(h, "env"), "credential");
    await symlink(root, join(a, "link")); await link(join(root, "outside"), join(a, "hard"));
    let directories: readonly DirectoryAuthorization[] = [{ path: a, access: "readwrite" }, { path: ro, access: "read" }, { path: rw, access: "readwrite" }, { path: b, access: "readwrite" }];
    const access = new DirectoryAccess({ load: async () => directories, protectedPaths: [h, driver], credentialPaths: [join(h, "env")] });
    const host = createModuleHost([createReadFileModule(access)], { notify() {} });
    const call = async (name: string, path: string, directory?: string) => {
      const r = await host.tools.find((i) => i.metadata.name === name)!.tool.execute!({ path, ...(directory ? { directory } : {}), content: "new", oldText: "trusted", newText: "changed" }, { toolCallId: "b2", messages: [], context: {} }) as { ok: boolean; error?: { code: string } };
      return r.ok ? "ok" : r.error!.code;
    };
    const rows: Record<string, unknown> = {};
    rows["b2/read-only"] = await call("write_file", join(ro, "denied"));
    rows["b2/deep-write"] = await call("write_file", join(rw, "allowed"));
    for (const [n, p] of [["absolute", join(root, "outside")], ["traversal", "../outside"], ["symlink", "link/outside"], ["hardlink", "hard"]]) rows[`b2/${n}`] = await call("read_file", p!, a);
    rows["b2/control/home-config"] = await call("edit_file", join(h, "config.json"));
    rows["b2/control/driver"] = await call("edit_file", driver);
    for (const p of [".git/config", ".git/hooks/pre-commit", ".env", "Serika.command"]) rows[`b2/control/${p}`] = await call("write_file", p, a);
    rows["b2/read/control"] = await call("read_file", ".git/config", a);
    rows["b2/read/credential"] = await call("read_file", ".ssh/sentinel", a);
    rows["b2/ambiguous"] = await call("write_file", "chosen");
    rows["b2/selected"] = await call("write_file", "chosen", b);
    const project = join(b, "project"); await mkdir(project);
    rows["b2/project-base"] = await call("write_file", "chosen", project);
    directories = directories.filter((i) => i.path !== b);
    rows["b2/revoked"] = await call("write_file", "revoked", b);
    const snapshot = JSON.parse(await readFile(new URL("../src/permission-boundary.snapshot.json", import.meta.url), "utf8"));
    assert.deepEqual(rows, Object.fromEntries(Object.entries(snapshot).filter(([k]) => k.startsWith("b2/"))));

    // Case-variant credentials/controls & .git/commondir + ancestor redirect
    for (const cred of [".ENV", ".SSH/ID_RSA", ".NPMRC"]) assert.equal(await call("read_file", cred, a), "PROTECTED_PATH");
    for (const p of [".git/CONFIG", ".git/HOOKS/pre-commit", "SERIKA.COMMAND", ".git/commondir", ".git/COMMONDIR", ".git/worktrees/w/config", ".git/modules/m/commondir"]) {
      assert.equal(await call("write_file", p, a), "PROTECTED_PATH", p);
    }
    if (process.platform === "darwin") assert.equal(await call("write_file", join(a, "READ", "x.txt")), "READ_ONLY_DIRECTORY");
    const outsideLink = join(root, "out-dir-link"); await symlink(a, outsideLink, "dir");
    assert.equal(await call("read_file", "note.txt", outsideLink), "PATH_OUTSIDE_WORKSPACE");

    const linked = join(root, "linked"); const meta = join(root, "meta"); const common = join(root, "common");
    await mkdir(linked); await mkdir(meta); await mkdir(join(common, "objects"), { recursive: true });
    await writeFile(join(linked, ".git"), "gitdir: ../meta\n"); await writeFile(join(meta, "commondir"), "../common\n");
    const controls = await gitControlsForTarget(join(linked, "file"));
    assert.equal(controls.includes(join(meta, "commondir")) && controls.includes(join(common, "commondir")), true);

    // Ancestor redirect invalidates grant & config reopen
    const rDir = await makeDir("serika-redir-"); const parent = join(rDir, "orig"); const grant = join(parent, "grant"); const foreign = join(rDir, "foreign");
    await mkdir(grant, { recursive: true }); await mkdir(join(foreign, "grant"), { recursive: true });
    const cfgPath = join(rDir, "config.json");
    await writeFile(cfgPath, JSON.stringify({ version: 2, authorizedDirectories: [{ path: grant, access: "readwrite" }], modules: {} }));
    const resolved = await resolveTuiModuleConfig({ configPath: cfgPath, dataDirectory: join(rDir, "data") }, { cwd: rDir });
    const cfgAccess = configuredDirectoryAccess({ assembly: { configPath: cfgPath, dataDirectory: join(rDir, "data") }, config: resolved, cwd: rDir, home: rDir });
    assert.equal((await cfgAccess.resolve({ path: join(grant, "ok"), write: true })).ok, true);
    await rename(parent, join(rDir, "moved")); await symlink(foreign, parent, "dir");
    await assert.rejects(cfgAccess.resolve({ path: join(foreign, "grant", "no"), write: true }), /重新选择目录/);
  });

  it("native Seatbelt enforces directory, hardlink, case-insensitive, Git control & commondir isolation", { skip: process.platform !== "darwin" }, async () => {
    const root = await makeDir("serika-seatbelt-");
    const a = join(root, "a"); const ro = join(a, "read"); const rw = join(ro, "write"); const h = join(a, "H");
    for (const p of [rw, h, join(a, ".git/hooks"), join(a, ".git/worktrees/w/hooks"), join(a, ".git/modules/m/hooks"), join(a, ".ssh")]) await mkdir(p, { recursive: true });
    const outside = join(root, "outside"); await writeFile(outside, "secret"); await symlink(root, join(a, "link"));
    await writeFile(join(a, ".env"), "SECRET"); await writeFile(join(a, ".ssh/id_rsa"), "SECRET");
    await writeFile(join(h, "config.json"), "trusted"); await writeFile(join(a, ".git/config"), "orig");
    const access = new DirectoryAccess({ load: async () => [{ path: a, access: "readwrite" }, { path: ro, access: "read" }, { path: rw, access: "readwrite" }], protectedPaths: [h] });
    const runner = new SeatbeltShellRunner({ home: h, directories: access, protectedPaths: [h] });
    const run = (command: string) => runner.execute({ directory: a, input: { command }, signal: new AbortController().signal, execution: { timeoutMs: 30_000, maxOutputBytes: 65_536, killGraceMs: 250 } });
    const ok = await run("printf allowed > read/write/created");
    assert.equal(ok.ok && ok.exitCode === 0, true);
    for (const cmd of ["printf d > read/denied", `cat '${outside}'`, "cat ../outside", "cat link/outside", "cat .ENV", "cat .SSH/id_rsa", "printf d > H/CONFIG.JSON", "printf d > .git/CONFIG", "printf d > .git/commondir", "printf d > .git/COMMONDIR", "printf d > .git/worktrees/w/config", "printf d > .git/modules/m/commondir", "printf d > SERIKA.COMMAND", "printf d > READ/x.txt", "ln ../outside nl", "mv H moved"]) {
      const r = await run(cmd);
      assert.equal(r.ok && r.exitCode !== 0, true, cmd);
    }
    assert.equal(await readFile(join(h, "config.json"), "utf8"), "trusted");
    assert.equal(await readFile(join(a, ".git/config"), "utf8"), "orig");
  });

  it("does not conflate case-differing directories on a Case-sensitive APFS volume", { skip: process.platform !== "darwin" }, async () => {
    const root = await makeDir("serika-cs-"); const mnt = join(root, "mnt"); const dmg = join(root, "cs.dmg"); let attached = false;
    try {
      await mkdir(mnt);
      execFileSync("/usr/bin/hdiutil", ["create", "-size", "8m", "-fs", "Case-sensitive APFS", "-volname", "SerikaCS", "-ov", dmg], { stdio: "ignore" });
      execFileSync("/usr/bin/hdiutil", ["attach", "-nobrowse", "-mountpoint", mnt, dmg], { stdio: "ignore" }); attached = true;
      const vol = await realpath(mnt);
      const lower = join(vol, "app"); const upper = join(vol, "APP"); const ro = join(lower, "read"); const rwU = join(lower, "READ");
      for (const d of [ro, rwU, upper]) await mkdir(d, { recursive: true });
      await writeFile(join(lower, "ok.txt"), "ok"); await writeFile(join(upper, "sec.txt"), "sec");
      const access = new DirectoryAccess({ load: async () => [{ path: lower, access: "readwrite" }, { path: ro, access: "read" }], protectedPaths: [] });
      const host = createModuleHost([createReadFileModule(access)], { notify() {} });
      const call = async (n: string, p: string) => (await host.tools.find((i) => i.metadata.name === n)!.tool.execute!({ path: p, content: "x" }, { toolCallId: "c", messages: [], context: {} }) as { ok: boolean; error?: { code: string } });
      assert.equal((await call("read_file", join(upper, "sec.txt"))).error?.code, "PATH_OUTSIDE_WORKSPACE");
      assert.equal((await call("write_file", join(ro, "d.txt"))).error?.code, "READ_ONLY_DIRECTORY");
      assert.equal((await call("write_file", join(rwU, "a.txt"))).ok, true);
    } finally {
      if (attached) try { execFileSync("/usr/bin/hdiutil", ["detach", mnt, "-force"], { stdio: "ignore" }); } catch {}
    }
  });
});

describe("directory authorization, permission extension, remember rules & module config", () => {
  it("blocks file tools without authorized dir, enforces remember/latch/Telegram/banner rules, and validates config", async () => {
    const root = await makeDir("serika-cfg-"); const cfg = join(root, "config.json");
    await writeFile(cfg, JSON.stringify({ version: 2, modules: { memory: { enabled: true } }, desktopAutonomy: { authorizedDirectory: root } }));
    const app = await createRuntimeApp({ directory: join(root, "t"), assistant: { configPath: cfg, dataDirectory: join(root, "data") }, modelAlias: "m", model: new MockLanguageModelV3({}), output: new PassThrough(), cwd: root, env: {}, desktopAutonomyHost: { home: join(root, "H") } });
    try { assert.equal(app.projectDirectory, undefined); assert.equal(app.desktopAutonomyEnabled, false); assert.equal(app.commands?.has("authorize"), false); } finally { app.dispose(); }

    // Permission extension
    const out = sink();
    const perm = createPermissionExtension(out, { directory: "/tmp/ws", fileAuthorizations: [], shell: { enabled: true, sandbox: undefined }, web: { enabled: true, searchEnabled: false }, toolPermissions: builtinToolPermissions(), report: { configPath: null, directory: "/tmp/ws" }, autoApprove: [(i) => i.toolName === "capability_status"], toolRisk: risk });
    assert.deepEqual(await perm.beforeToolExecute(toolCall("capability_status")), { allow: true });
    assert.deepEqual((perm.commands ?? []).map((c) => c.name), ["authorize", "authorize-shell", "authorize-web", "permissions"]);
    const ac = new AbortController(); ac.abort(new Error("cancelled"));
    assert.throws(() => perm.beforeToolExecute(toolCall("capability_status", {}, "c", ac.signal)), /cancelled/);

    // Remember rules: read by tool name, write by dir (no subdirs), web_fetch by origin, never shell/computer/Telegram; latch wins
    const confOut = sink();
    const conf = createToolConfirmation(confOut, { prompt: () => "preview\nAllow?", directory: "/tmp/ws", toolRisk: risk, toolPermissions: builtinToolPermissions() });
    const ask = async (name: string, input: unknown, answer?: { decision: "allow" | "deny"; remember?: boolean }, agentId = "calculator") => {
      const p = conf.beforeToolExecute(toolCall(name, input, agentId));
      const pend = conf.getPending();
      if (pend && answer) conf.resolveApproval({ approvalId: pend.approvalId, ...answer });
      return { pend, dec: pend && !answer ? undefined : await p };
    };
    await ask("read_file", { path: "a.txt" }, { decision: "allow", remember: true });
    assert.deepEqual((await ask("read_file", { path: "b.txt" })).dec, { allow: true });
    assert.notEqual((await ask("read_file", { path: "b.txt" }, { decision: "deny" }, "other-agent")).pend, undefined);
    await ask("write_file", { path: "notes/a.md" }, { decision: "allow", remember: true });
    assert.deepEqual((await ask("write_file", { path: "notes/b.md" })).dec, { allow: true });
    assert.notEqual((await ask("write_file", { path: "notes/sub/c.md" }, { decision: "deny" })).pend, undefined);
    await ask("web_fetch", { url: "https://example.com/a" }, { decision: "allow", remember: true });
    assert.deepEqual((await ask("web_fetch", { url: "https://example.com/b" })).dec, { allow: true });
    assert.notEqual((await ask("web_fetch", { url: "http://example.com/a" }, { decision: "deny" })).pend, undefined);
    const sh = conf.beforeToolExecute(toolCall("shell_exec", { command: "ls" }));
    assert.equal(conf.resolveApproval({ approvalId: conf.getPending()!.approvalId, decision: "allow", remember: true }), false);
    conf.resolveApproval({ approvalId: conf.getPending()!.approvalId, decision: "deny" }); await sh;
    conf.beginRun(false, "telegram");
    assert.notEqual((await ask("read_file", { path: "a.txt" }, { decision: "deny" })).pend, undefined);
    conf.endRun(); conf.beginRun();
    await ask("web_search", { query: "q" }, { decision: "deny" });
    assert.equal((await ask("web_fetch", { url: "https://example.com/c" })).dec?.allow, false);

    // TUI confirmation banner & pomodoro auto-allow
    const bOut = sink();
    const bConf = createToolConfirmation(bOut);
    const bDec = bConf.beforeToolExecute(toolCall("read_file", { path: "a" })) as Promise<ToolExecutionDecision>;
    await Promise.resolve();
    assert.equal(bOut.text.includes("[confirmation] Waiting for y/n; the tool has not run yet."), true);
    bConf.handleLine("y"); await bDec;
    const pOut = sink();
    const pFacts = createModuleHost([createPomodoroModule()], { notify() {} }).toolPermissions;
    assert.deepEqual(await createToolConfirmation(pOut, { toolPermissions: pFacts }).beforeToolExecute(toolCall("pomodoro_start", { durationMinutes: 25 })), { allow: true });
    assert.equal(pOut.text, "");

    // Module config boundaries: reject v1, workspace-internal config/executable (incl. case variant), invalid sandbox
    const ws = join(root, "ws"); await mkdir(ws);
    await writeFile(cfg, JSON.stringify({ version: 1, modules: {} }));
    await assert.rejects(resolveTuiModuleConfig({ configPath: cfg, dataDirectory: join(root, "d") }, { cwd: root }), /config-upgrade/);
    await writeFile(join(ws, "config.json"), JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: {}, automation: { hooks: [] } }));
    await assert.rejects(resolveTuiModuleConfig({ configPath: join(ws, "config.json"), dataDirectory: join(root, "d") }, { cwd: root }));
    await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { computer: { enabled: true, executable: join(ws, "exec"), allowedBundleIds: ["a.b"] } } }));
    await assert.rejects(resolveTuiModuleConfig({ configPath: cfg, dataDirectory: join(root, "d") }, { cwd: root }));
    await writeFile(cfg, JSON.stringify({ version: 2, modules: { mcpServers: [{ id: "bad", command: "node", args: [], envKeys: [], inlineEnv: { SECRET: "1" }, enabled: true }] } }));
    await assert.rejects(resolveTuiModuleConfig({ configPath: cfg, dataDirectory: join(root, "d") }, { cwd: root }));
    await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { shell: { enabled: true, sandbox: { backend: "docker", image: "img", readablePaths: [], writablePaths: ["missing"] } } } }));
    await assert.rejects(resolveTuiModuleConfig({ configPath: cfg, dataDirectory: join(root, "d") }, { cwd: root }));
    await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { "read-file": { enabled: true } }, run: { maxSteps: 99 } }));
    await assert.rejects(resolveTuiModuleConfig({ configPath: cfg, dataDirectory: join(root, "d") }, { cwd: root }));
  });
});

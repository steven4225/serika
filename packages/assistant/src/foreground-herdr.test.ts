import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { AgentError, hashCanonicalJson } from "@serika/core";
import { createRuntimeApp } from "./app.js";
import { createAssistantController, type AssistantController } from "./assistant-controller.js";
import { formatCapabilitySummary } from "./capability-status.js";
import { createCompactionChecklist } from "./compaction-records.js";
import { createExecutionRecordStore } from "./execution-record-store.js";
import { AUTONOMOUS_INSTRUCTIONS, FOREGROUND_INSTRUCTIONS } from "./foreground-autonomy.js";
import { HerdrClient, herdrControlSchema, herdrReadSchema } from "./herdr.js";
import { resolveTuiModuleConfig } from "./tui-module-config.js";
import { workTaskPhase } from "./work-task-store.js";

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const tempDirs: string[] = [];
afterEach(async () => { await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
async function makeDir(prefix = "serika-fh-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}
function obsId(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if ("observationId" in value && typeof value.observationId === "string") return value.observationId;
  for (const child of Object.values(value)) { const id = obsId(child); if (id) return id; }
  return undefined;
}
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 6_000) {
  const deadline = Date.now() + ms;
  while (!(await cond())) { if (Date.now() > deadline) throw new Error("Timed out waiting for fixture"); await delay(5); }
}
const chunksOf = (batch: { id: string; name: string; input: unknown }[]) => ({
  stream: simulateReadableStream({ chunks: [
    { type: "stream-start" as const, warnings: [] },
    ...batch.map((c) => ({ type: "tool-call" as const, toolCallId: c.id, toolName: c.name, input: JSON.stringify(c.input) })),
    { type: "finish" as const, finishReason: { unified: batch.length ? "tool-calls" as const : "stop" as const, raw: undefined }, usage },
  ] }),
});

describe("HerdrClient security & argv boundaries", () => {
  async function clientFixture() {
    const root = await makeDir("serika-herdr-cli-");
    const directory = join(root, "dir"), bin = join(root, "bin"), home = join(root, "H");
    await Promise.all([mkdir(directory), mkdir(bin), mkdir(home)]);
    const secret = randomUUID(), stateFile = join(root, "state.json"), log = join(root, "calls.jsonl");
    const set = (mode: string) => writeFile(stateFile, JSON.stringify(mode));
    await set("normal");
    await writeFile(join(bin, "herdr"), `#!${process.execPath}
import {readFileSync,appendFileSync,writeFileSync} from 'node:fs';
const argv=process.argv.slice(2),mode=JSON.parse(readFileSync(${JSON.stringify(stateFile)},'utf8'));
if(Object.keys(process.env).some(k=>k.startsWith('HERDR_')||k==='API_KEY'))process.exit(1);
appendFileSync(${JSON.stringify(log)},JSON.stringify(argv)+'\\n');
if(mode==='server-not-running'||(mode==='discovery'&&argv[1]==='broken')){console.error(JSON.stringify({error:{code:'server_not_running',message:'password='+${JSON.stringify(secret)}}}));process.exit(1);}
if(mode==='invalid-json'){console.log('password='+${JSON.stringify(secret)});process.exit(0);}
if(mode==='invalid-metadata'){console.log('{}');process.exit(0);}
const id={pane_id:argv[4]==='w1:p2'?'w1:p2':'w1:p1',terminal_id:argv[4]==='w1:p2'?'t2':mode==='replaced'?'repl':'t1'};
const agent={...id,agent:mode==='wrong-kind'||argv[4]==='w1:p2'?'codex':'pi',agent_status:mode==='busy'?'working':mode==='state-unknown'?'unknown':'idle',state_change_seq:3};
if(argv[0]==='session')console.log(JSON.stringify({sessions:[{name:'offline',running:true},...(mode==='discovery'?[{name:'broken',running:true},{name:'stopped',running:false}]:[])]}));
else if(argv[2]==='pane')console.log(JSON.stringify({result:argv[3]==='list'?{type:'pane_list',panes:[{...id,terminal_title_stripped:'password='+${JSON.stringify(secret)}},...(mode==='discovery'?[{pane_id:'w1:p2',terminal_id:'t2',terminal_title_stripped:'Other'}]:[])]}:{type:'pane_info',pane:id}}));
else if(argv[3]==='read'){process.stdout.write('answer\\npassword='+${JSON.stringify(secret)});if(mode==='replace-after-read')writeFileSync(${JSON.stringify(stateFile)},JSON.stringify('replaced'));}
else if(argv[3]==='prompt'&&mode==='unknown'){console.error('password='+${JSON.stringify(secret)});process.exit(1);}
else if(argv[3]==='prompt'&&mode==='cancel')setTimeout(()=>console.log(JSON.stringify({result:{type:'agent_prompted',agent}})),60000);
else console.log(JSON.stringify({result:argv[3]==='send-keys'?{type:'ok'}:{type:argv[3]==='prompt'?'agent_prompted':'agent_info',agent}}));`);
    await chmod(join(bin, "herdr"), 0o755);
    const client = new HerdrClient({ cwd: root, authorizedDirectory: directory, env: { HOME: home, PATH: bin, HERDR_ENV: "1", API_KEY: secret } });
    const target = { authorizedDirectory: directory, session: "offline", paneId: "w1:p1", terminalId: "t1" };
    const calls = async (): Promise<string[][]> => (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    return { root, directory, client, target, secret, set, calls };
  }

  it("uses literal argv slots, strips secrets, validates schemas, and rejects replacement/foreign/busy/non-Pi targets", async () => {
    const f = await clientFixture();
    const evilText = "--help; $(touch no)\n\"q\" 's'";
    assert.equal((await f.client.execute(f.target, { action: "prompt", text: evilText })).ok, true);
    assert.equal((await f.client.execute(f.target, { action: "prompt", text: "-x" })).ok, true);
    const rd = await f.client.execute(f.target, { action: "read" });
    assert.ok(rd.ok && !JSON.stringify(rd).includes(f.secret));
    assert.deepEqual((await f.calls()).filter((a) => a[3] === "prompt"), [
      ["--session", "offline", "agent", "prompt", "w1:p1", evilText],
      ["--session", "offline", "agent", "prompt", "w1:p1", "-x"],
    ]);
    await assert.rejects(f.client.panes("--current"), /会话名称无效/);
    assert.equal(herdrReadSchema.safeParse({ action: "read", session: "other" }).success, false);
    assert.equal(herdrControlSchema.safeParse({ action: "input", key: "rm -rf /" }).success, false);

    for (const mode of ["replaced", "wrong-kind", "busy", "server-not-running", "invalid-json", "invalid-metadata"]) {
      await f.set(mode);
      const res = await f.client.execute(f.target, { action: "prompt", text: "t" });
      assert.equal(res.ok, false, mode);
      assert.ok(!JSON.stringify(res).includes(f.secret));
    }
    assert.equal((await f.client.execute({ ...f.target, authorizedDirectory: f.root }, { action: "read" })).ok, false);
    await f.set("replace-after-read");
    assert.equal((await f.client.execute(f.target, { action: "read" })).ok, false);

    // Discovery reports failures safely & rejects forbidden/multi-dir/case-variant binaries
    await f.set("discovery");
    const disc = await f.client.discover();
    assert.equal(disc.candidates.length, 1);
    assert.ok(!JSON.stringify(disc).includes(f.secret));
    const forbidden = new HerdrClient({ cwd: f.root, authorizedDirectory: f.root, env: { PATH: join(f.root, "bin") } });
    assert.equal((await forbidden.discover()).failures[0]?.error.code, "HERDR_BINARY_FORBIDDEN");
    const dir2 = join(f.root, "second-dir"); await mkdir(dir2);
    await writeFile(join(dir2, "herdr"), "#!/bin/sh\nexit 0\n"); await chmod(join(dir2, "herdr"), 0o700);
    const multi = new HerdrClient({ cwd: f.root, authorizedDirectory: null, authorizedDirectories: [f.directory, dir2], env: { HOME: join(f.root, "H"), PATH: process.platform === "darwin" ? join(f.root, "SECOND-DIR") : dir2 } });
    await assert.rejects(multi.sessions(), /授权目录之外/);
  });

  it("maps sending failure and cancel-after-dispatch to TOOL_OUTCOME_UNKNOWN while keeping cancel-before-dispatch silent", async () => {
    const f = await clientFixture();
    await f.set("unknown");
    await assert.rejects(f.client.execute(f.target, { action: "prompt", text: "t" }), (e: unknown) => e instanceof AgentError && e.data.code === "TOOL_OUTCOME_UNKNOWN" && !e.message.includes(f.secret));
    assert.deepEqual((await f.calls()).map((a) => a[3]), ["get", "get", "prompt"]);

    const f2 = await clientFixture();
    const pre = await f2.client.execute(f2.target, { action: "prompt", text: "t" }, AbortSignal.abort());
    assert.equal(!pre.ok && pre.error.code, "HERDR_CANCELLED");
    await assert.rejects(readFile(join(f2.root, "calls.jsonl")), { code: "ENOENT" });
    await f2.set("cancel");
    const ac = new AbortController();
    const p = f2.client.execute(f2.target, { action: "prompt", text: "t" }, ac.signal);
    const rej = assert.rejects(p, (e: unknown) => e instanceof AgentError && e.data.code === "TOOL_OUTCOME_UNKNOWN");
    await waitFor(async () => (await f2.calls().catch(() => [])).some((a) => a[3] === "prompt"));
    ac.abort();
    await rej;
  });
});

describe("foreground Herdr & wiring", () => {
  async function herdrAppFixture(opts: { source?: "desktop" | "telegram"; mode?: string; stale?: boolean; calls: { name: string; input: unknown }[]; fixedTarget?: boolean; onReq?: (i: number) => Promise<void> }) {
    const root = await makeDir("serika-fg-herdr-");
    const directory = join(root, "work"), bin = join(root, "bin"), home = join(root, "home"), log = join(root, "calls.jsonl"), state = join(root, "state.json");
    await Promise.all([mkdir(directory), mkdir(bin), mkdir(home)]);
    const set = (m: string) => writeFile(state, JSON.stringify(m));
    await set(opts.mode ?? "normal");
    await writeFile(join(bin, "herdr"), `#!${process.execPath}
import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
const a=process.argv.slice(2),mode=JSON.parse(readFileSync(${JSON.stringify(state)},'utf8'));
appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');
const id=p=>({pane_id:p,terminal_id:mode==='replaced'&&p==='p2'?'repl':p==='p1'?'t1':'t2'});
const agent={...id(a[4]),agent:'pi',agent_status:'idle',state_change_seq:1};
if(a[0]==='session')console.log(JSON.stringify({sessions:[{name:'offline',running:true}]}));
else if(a[2]==='pane'&&a[3]==='list')console.log(JSON.stringify({result:{panes:(mode==='one'?['p2']:mode==='fixed'?['p1']:['p1','p2']).map(p=>({...id(p),terminal_title_stripped:'Pi '+p}))}}));
else if(a[2]==='pane')console.log(JSON.stringify({result:{type:'pane_info',pane:id(a[4])}}));
else if(a[3]==='read')console.log('answer.json sum=15');
else if(a[3]==='send-keys')console.log(JSON.stringify({result:{type:'ok'}}));
else if(a[3]==='prompt'&&mode==='unknown')process.exit(1);
else {if(a[3]==='prompt')writeFileSync(${JSON.stringify(join(directory, "answer.json"))},JSON.stringify({sum:15}));console.log(JSON.stringify({result:{type:a[3]==='prompt'?'agent_prompted':'agent_info',agent}}));}`);
    await chmod(join(bin, "herdr"), 0o700);
    const configPath = join(root, "config.json");
    const targetCfg = opts.fixedTarget
      ? { authorizedDirectory: directory, session: "offline", paneId: "p1", terminalId: "t1" }
      : opts.stale ? { authorizedDirectory: directory, session: "old", paneId: "gone", terminalId: "old" } : undefined;
    await writeFile(configPath, JSON.stringify({
      version: 2, authorizedDirectories: [{ path: directory, access: "readwrite" }],
      ...(opts.fixedTarget ? { desktopAutonomy: { authorizedDirectory: directory }, telegramAutonomy: { authorizedDirectory: directory, botId: 1, userId: 2, chatId: 3, threadId: "thread" } } : {}),
      modules: { "read-file": { enabled: true }, terminal: { enabled: true, ...(targetCfg ? { target: targetCfg } : {}) } },
    }));
    const plan = opts.calls.length && opts.calls[0]?.name !== "herdr_pi_discover" ? [{ name: "herdr_pi_discover", input: {} }, ...opts.calls] : opts.calls;
    let step = 0; const contracts: string[][] = []; const systems: string[] = [];
    const app = await createRuntimeApp({
      cwd: root, env: { HOME: home, PATH: bin }, directory: join(root, "tr"), output: new PassThrough(),
      assistant: { configPath, threadId: "thread", dataDirectory: join(root, "data") }, desktopAutonomyHost: { home }, authorizeTelegramAutonomy: () => true, modelAlias: "scripted",
      model: new MockLanguageModelV3({ doStream: async (req) => {
        contracts.push((req.tools ?? []).map((t) => t.name));
        systems.push(req.prompt.filter((m) => m.role === "system").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n"));
        const idx = step++;
        await opts.onReq?.(idx);
        const c = plan[idx];
        return chunksOf(c ? [{ id: `c-${step}`, name: c.name, input: c.input }] : []);
      } }),
    });
    const controller = createAssistantController(app);
    const calls = async (): Promise<string[][]> => (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const run = async (text = "use Pi") => {
      const done = new Promise<void>((r) => { const off = controller.subscribe((e) => { if (e.type === "state" && e.state.kind === "idle") { off(); r(); } }); });
      const keep = setInterval(() => {}, 1000);
      try { const s = await controller.run(text, opts.source === "telegram" ? { source: "telegram" } : { desktopEntry: true }); assert.ok(s.ok); await done; return s.runId; }
      finally { clearInterval(keep); }
    };
    return { root, directory, app, controller, calls, run, set, contracts, systems };
  }

  const promptCall = { name: "herdr_pi_control", input: { action: "prompt", text: "sum 15" } };

  it("blocks discovery until choice, removes discover, sticks across reads/control, and blocks adopted hallucinations", async () => {
    const f = await herdrAppFixture({ calls: [{ name: "herdr_pi_discover", input: {} }, { name: "herdr_pi_discover", input: { refresh: true } }, { name: "herdr_pi_read", input: { action: "get" } }, promptCall, { name: "read_file", input: { path: "answer.json" } }] });
    let choices = 0, approvals = 0;
    const off = f.controller.subscribe((e) => {
      if (e.type === "herdr-selection") { choices++; assert.equal(f.controller.selectHerdrTarget({ selectionId: e.selection.selectionId, candidateId: e.selection.candidates[1]!.candidateId }), true); }
      if (e.type === "approval" && e.approval.preview) {
        if (e.approval.toolName === "herdr_pi_control") approvals++;
        assert.equal(f.controller.confirm({ approvalId: e.approval.approvalId, decision: "allow", remember: true }), false);
        f.controller.confirm({ approvalId: e.approval.approvalId, decision: "allow" });
      }
    });
    try {
      const id = await f.run();
      assert.equal(choices, 1); assert.equal(approvals, 1);
      assert.ok(f.contracts.length > 2);
      assert.ok(f.contracts.every((n) => n.includes("herdr_pi_discover")));
      // Step 1 appends post-discover host-selection feedback at the tail via loop.ts; the entire system prefix stays byte-identical on every step.
      assert.ok(f.systems[1]!.startsWith(f.systems[0]! + "\n\nCurrent Run Pi target after host selection: "));
      assert.ok(f.systems.slice(2).every((s) => s === f.systems[0]), "system prefix must remain byte-for-byte stable across adoption steps");
      const rec = await f.controller.runs.get(id);
      assert.equal(rec?.tools[1]?.startedAt, null);
      assert.match(rec?.tools[1]?.errorPreview ?? "", /HERDR_TARGET_ALREADY_ADOPTED/);
      assert.deepEqual(JSON.parse(await readFile(join(f.directory, "answer.json"), "utf8")), { sum: 15 });
    } finally { off(); await f.controller.shutdown(); }
  });

  it("rejects replacement before dispatch, keeps unknown dispatch stopped without readback, and never redirects stale bindings", async () => {
    const f1 = await herdrAppFixture({ mode: "one", calls: [promptCall] });
    let changed: Promise<void> | undefined;
    const off1 = f1.controller.subscribe((e) => {
      if (e.type === "approval" && e.approval.preview) changed = f1.set("replaced").then(() => { f1.controller.confirm({ approvalId: e.approval.approvalId, decision: "allow" }); });
    });
    try {
      const id = await f1.run(); await changed;
      assert.equal((await f1.calls()).some((a) => a[3] === "prompt"), false);
      assert.match(JSON.stringify(await f1.controller.runs.get(id)), /HERDR_TARGET_CHANGED/);
    } finally { off1(); await f1.controller.shutdown(); }

    const f2 = await herdrAppFixture({ mode: "unknown", calls: [promptCall, { name: "herdr_pi_read", input: { action: "read" } }] });
    const off2 = f2.controller.subscribe((e) => {
      if (e.type === "herdr-selection") f2.controller.selectHerdrTarget({ selectionId: e.selection.selectionId, candidateId: e.selection.candidates[1]!.candidateId });
      if (e.type === "approval" && e.approval.preview) f2.controller.confirm({ approvalId: e.approval.approvalId, decision: "allow" });
    });
    try {
      const id = await f2.run();
      assert.equal((await f2.calls()).filter((a) => a[3] === "prompt").length, 1);
      assert.equal((await f2.calls()).filter((a) => a[3] === "read").length, 0);
      assert.equal((await f2.controller.runs.get(id))?.tools.at(-1)?.status, "unknown");
    } finally { off2(); await f2.controller.shutdown(); }

    const f3 = await herdrAppFixture({ mode: "one", stale: true, calls: [promptCall] });
    const off3 = f3.controller.subscribe((e) => {
      if (e.type === "herdr-selection") f3.controller.selectHerdrTarget({ selectionId: e.selection.selectionId, candidateId: null });
    });
    try {
      const id = await f3.run();
      assert.equal((await f3.calls()).some((a) => a[3] === "prompt"), false);
      assert.match(JSON.stringify(await f3.controller.runs.get(id)), /HERDR_TARGET_SELECTION_CANCELLED/);
    } finally { off3(); await f3.controller.shutdown(); }

    // Historical steer cannot become target evidence
    const f4 = await herdrAppFixture({ calls: [] });
    try {
      const t = f4.app.foregroundHerdr!;
      const cur = { id: "new", role: "user" as const, parts: [{ type: "text" as const, text: "current" }] };
      const old = { id: "old", role: "user" as const, metadata: { source: "steer" }, parts: [{ type: "text" as const, text: "offline p1" }] };
      t.begin(cur); t.observeSteers([old, cur]);
      const bad = await t.discover({ requested: { session: "offline", paneId: "p1", sourceQuote: "offline p1" } });
      assert.equal(!bad.ok && bad.error.code, "HERDR_REQUEST_EVIDENCE_INVALID");
      t.end();
    } finally { await f4.controller.shutdown(); }
  });

  it("reuses one send approval for fixed Herdr target and browser CLI, and rejects invalid terminal configs", async () => {
    const f = await herdrAppFixture({ source: "desktop", mode: "fixed", fixedTarget: true, calls: [
      { name: "herdr_pi_discover", input: {} }, { name: "herdr_pi_read", input: { action: "get" } },
      { name: "herdr_pi_control", input: { action: "prompt", text: "go" } }, { name: "herdr_pi_control", input: { action: "stop" } },
    ] });
    const approvals: string[] = [];
    const off = f.controller.subscribe((e) => {
      if (e.type === "approval" && e.approval.preview) { approvals.push(e.approval.toolName); f.controller.confirm({ approvalId: e.approval.approvalId, decision: "allow" }); }
    });
    try {
      await f.run();
      assert.deepEqual(approvals, ["herdr_pi_control"]);
      assert.equal((await f.calls()).filter((a) => a[3] === "prompt").length, 1);
    } finally { off(); await f.controller.shutdown(); }

    // Foreground wiring with shell enabled & terminal disabled + compaction checklist
    const wRoot = await makeDir("serika-fg-wire-");
    const ws = join(wRoot, "workspace"), cfg = join(wRoot, "config.json");
    await mkdir(ws);
    await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { shell: { enabled: true }, terminal: { enabled: false } } }));
    const systems: string[] = []; let step = 0;
    const wApp = await createRuntimeApp({ cwd: wRoot, env: {}, directory: join(wRoot, "tr"), output: new PassThrough(), assistant: { configPath: cfg, threadId: "t", dataDirectory: join(ws, ".runloom") }, modelAlias: "scripted", model: new MockLanguageModelV3({ doStream: async (opts) => {
      systems.push(JSON.stringify(opts.prompt.filter((m) => m.role === "system")));
      return chunksOf(step++ === 0 ? [{ id: "d", name: "shell_exec", input: { command: `${quote(process.execPath)} --version` } }] : []);
    } }) });
    const wCtrl = createAssistantController(wApp);
    wCtrl.subscribe((e) => { if (e.type === "approval" && e.approval.preview) wCtrl.confirm({ approvalId: e.approval.approvalId, decision: "allow" }); });
    try {
      const done = new Promise<void>((r) => { const u = wCtrl.subscribe((e) => { if (e.type === "state" && e.state.kind === "idle") { u(); r(); } }); });
      assert.ok((await wCtrl.run("node version", { desktopEntry: true })).ok); await done;
      assert.ok(systems.every((s) => s.includes(JSON.stringify(FOREGROUND_INSTRUCTIONS).slice(1, -1)) && !s.includes(AUTONOMOUS_INSTRUCTIONS.slice(0, 65))));
      assert.equal(hashCanonicalJson(formatCapabilitySummary(wApp.getCapabilities!())), hashCanonicalJson(formatCapabilitySummary(wApp.getCapabilities!())));
      await mkdir(join(wRoot, "chk"));
      const recs = createExecutionRecordStore(join(wRoot, "chk"));
      await recs.startRun({ runId: "r", threadId: "t", phase: "primary" });
      await recs.recordToolEvent("r", { id: "1", type: "tool.call.requested", runId: "r", threadId: "t", sequence: 1, occurredAt: new Date(0).toISOString(), data: { toolCallId: "u", toolName: "shell_exec", input: { command: "pi --v" } } });
      await recs.recordToolEvent("r", { id: "2", type: "tool.call.started", runId: "r", threadId: "t", sequence: 2, occurredAt: new Date(0).toISOString(), data: { toolCallId: "u", toolName: "shell_exec" } });
      await recs.recoverInterrupted("t");
      assert.match(JSON.stringify(createCompactionChecklist({ messages: [], permissions: undefined, runs: await recs.listRuns("t"), maxTokens: 2000 })), /unknown/);
    } finally { await wCtrl.shutdown(); }

    // Terminal config boundaries
    const tRoot = await makeDir("serika-term-cfg-"), tDir = join(tRoot, "dir"); await mkdir(tDir);
    const tCfg = { version: 2, authorizedDirectories: [{ path: tDir, access: "readwrite" }], modules: { terminal: { enabled: true } } };
    await writeFile(join(tDir, "config.json"), JSON.stringify(tCfg));
    await assert.rejects(resolveTuiModuleConfig({ configPath: join(tDir, "config.json"), dataDirectory: join(tRoot, "d") }, { cwd: tRoot }), /outside the workspace/);
    const out = join(tRoot, "config.json");
    await writeFile(out, JSON.stringify({ ...tCfg, modules: { terminal: { enabled: true, target: { authorizedDirectory: tRoot, session: "o", paneId: "p1", terminalId: "t1" } } } }));
    await assert.rejects(resolveTuiModuleConfig({ configPath: out, dataDirectory: join(tRoot, "d") }, { cwd: tRoot }), /exact projectDirectory/);
    await writeFile(out, JSON.stringify({ ...tCfg, projectDirectory: "./dir", modules: { ...tCfg.modules, shell: { enabled: true, sandbox: { backend: "docker", image: "fx", readablePaths: ["."], writablePaths: ["."] } } } }));
    await assert.rejects(resolveTuiModuleConfig({ configPath: out, dataDirectory: join(tRoot, "d") }, { cwd: tRoot }), /cannot be combined with Docker/);
  });
});

describe("Computer Controller fault boundaries", () => {
  const target = { bundleId: "com.apple.TextEdit", pid: 123, windowId: 456 };
  for (const mode of ["deny", "cancel-approval", "disconnect", "cancel-dispatched"] as const) {
    it(`retains honest receipts and never replays after ${mode}`, { skip: process.platform !== "darwin" }, async () => {
      const root = await makeDir("serika-comp-ctrl-");
      const ws = join(root, "ws"); await mkdir(ws);
      const execPath = join(root, "driver.cjs"), callsPath = join(root, "calls.jsonl"), effectPath = join(root, "effect.txt");
      await writeFile(execPath, `#!${process.execPath}
const fs=require('node:fs');let t='';process.stdin.on('data',c=>t+=c);process.stdin.on('end',()=>{const n=process.argv[3];fs.appendFileSync(${JSON.stringify(callsPath)},JSON.stringify({name:n})+'\\n');if(n==='list_apps')return console.log(JSON.stringify({apps:[{pid:123,bundle_id:'com.apple.TextEdit',running:true}]}));if(n==='list_windows')return console.log(JSON.stringify({windows:[{pid:123,window_id:456,title:'fx'}]}));if(n==='get_window_state')return console.log(JSON.stringify({pid:123,window_id:456,elements:[{element_index:0,role:'AXWindow'},{element_index:1,parent_index:0,role:'AXTextArea',element_token:'tok',value:'before'}]}));fs.writeFileSync(${JSON.stringify(effectPath)},JSON.parse(t).text);if(${JSON.stringify(mode)}==='disconnect')return console.log('broken');setInterval(()=>{},1000);});`);
      await chmod(execPath, 0o700);
      const configPath = join(root, "config.json");
      await writeFile(configPath, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { computer: { enabled: true, executable: execPath, allowedBundleIds: [target.bundleId] } } }));
      let step = 0;
      const model = new MockLanguageModelV3({ doStream: async (params) => {
        const s = step++;
        if (s === 0) return chunksOf([{ id: "c0", name: "computer_observe", input: target }]);
        if (s === 1) return chunksOf([{ id: "c1", name: "computer_action", input: { ...target, observationId: obsId(params.prompt), elementToken: "tok", action: "type_text", text: "fx" } }]);
        return chunksOf([]);
      } });
      const opts = { directory: join(root, "tr"), assistant: { dataDirectory: join(ws, ".runloom"), threadId: "cf", configPath }, modelAlias: "mock", model, output: new PassThrough(), env: process.env, cwd: root };
      let ctrl = createAssistantController(await createRuntimeApp(opts));
      const approvals = new Set<string>(); let cancelled: Promise<void> | undefined; let oldApproval = "";
      ctrl.subscribe((e) => {
        if (e.type !== "approval" || !e.approval.preview.trim() || approvals.has(e.approval.approvalId)) return;
        assert.equal(e.approval.remember, undefined);
        approvals.add(e.approval.approvalId); oldApproval = e.approval.approvalId;
        if (mode === "cancel-approval") { cancelled = ctrl.cancel(); return; }
        ctrl.confirm({ approvalId: e.approval.approvalId, decision: mode === "deny" ? "deny" : "allow" });
      });
      try {
        const wt = await ctrl.workTasks.create({ goal: "Comp", constraints: [], acceptance: [{ id: "h", description: "r", method: "human", verification: { kind: "human" }, required: true }] }); assert.ok(wt.ok);
        const st = await ctrl.workTasks.run({ id: wt.value.id, expectedRevision: wt.value.revision }); assert.ok(st.ok);
        if (mode === "cancel-dispatched") { await waitFor(async () => readFile(effectPath, "utf8").then(() => true, () => false)); await ctrl.cancel(); }
        await waitFor(() => ctrl.getSnapshot().state.kind === "idle"); await cancelled;
        assert.equal(ctrl.confirm({ approvalId: oldApproval, decision: "allow" }), false);
        const dispatched = mode === "disconnect" || mode === "cancel-dispatched";
        const calls = (await readFile(callsPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
        assert.equal(calls.filter((c) => c.name === "type_text").length, dispatched ? 1 : 0);
        const expected = dispatched ? "unknown" : mode === "deny" ? "failed" : "not_started";
        assert.equal((await ctrl.runs.get(st.runId))?.tools.find((t) => t.toolName === "computer_action")?.status, expected);
        if (dispatched) assert.equal(ctrl.getSnapshot().lastPrimaryResult?.error?.code, "TOOL_OUTCOME_UNKNOWN");
        const task = await ctrl.workTasks.get(wt.value.id);
        assert.equal(task.ok && workTaskPhase(task.value), dispatched ? "needs_review" : "paused");
        await ctrl.shutdown();
        ctrl = createAssistantController(await createRuntimeApp(opts));
        assert.equal((await ctrl.runs.get(st.runId))?.tools.find((t) => t.toolName === "computer_action")?.status, expected);
      } finally { await ctrl.shutdown(); }
    });
  }
});

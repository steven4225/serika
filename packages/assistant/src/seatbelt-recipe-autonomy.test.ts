import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createRuntimeApp } from "./app.js";
import { createAssistantController } from "./assistant-controller.js";
import { assistantDataPaths } from "./data-paths.js";
import { RecipeStore, type RecipeEntry } from "./recipe-store.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const chunksOf = (batch: { id: string; name: string; input: unknown }[]) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      ...batch.map(call => ({ type: "tool-call" as const, toolCallId: call.id, toolName: call.name, input: JSON.stringify(call.input) })),
      { type: "finish" as const, finishReason: { unified: batch.length ? "tool-calls" as const : "stop" as const, raw: undefined }, usage },
    ],
  }),
});

interface FixtureOptions {
  desktopAutonomy?: boolean;
  telegramAutonomy?: { threadId?: string };
  authorizeTelegram?: () => boolean;
  threadId?: string;
  calls: (ctx: { workDir: string; outsideSecret: string; seeded: Record<string, RecipeEntry> }) => { name: string; input: unknown }[];
  seed?: (ctx: { workDir: string; outsideSecret: string; saveRecipe: (id: string, command: string) => Promise<RecipeEntry>; store: RecipeStore }) => Promise<Record<string, RecipeEntry>>;
}

async function createRecipeAutonomyFixture(options: FixtureOptions) {
  const root = await makeDir("serika-seatbelt-recipe-");
  const workDir = join(root, "work");
  const homeDir = join(root, "home");
  const dataDir = join(root, "data");
  const transcriptDir = join(root, "tr");
  await Promise.all([mkdir(workDir), mkdir(homeDir), mkdir(dataDir), mkdir(transcriptDir)]);

  const outsideSecret = join(root, "outside-secret.txt");
  await writeFile(outsideSecret, "TOP-SECRET");

  const configPath = join(root, "config.json");
  await writeFile(configPath, JSON.stringify({
    version: 2,
    authorizedDirectories: [{ path: workDir, access: "readwrite" }],
    ...(options.desktopAutonomy ? { desktopAutonomy: { authorizedDirectory: workDir } } : {}),
    ...(options.telegramAutonomy
      ? {
          telegramAutonomy: {
            authorizedDirectory: workDir,
            botId: 101,
            userId: 202,
            chatId: 303,
            ...(options.telegramAutonomy.threadId ? { threadId: options.telegramAutonomy.threadId } : {}),
          },
        }
      : {}),
    modules: {
      shell: { enabled: true },
      "read-file": { enabled: true },
    },
  }));

  const paths = assistantDataPaths(dataDir);
  const store = new RecipeStore(workDir, paths.recipes);
  const signal = new AbortController().signal;
  const threadId = options.threadId ?? "thread-1";
  const saveRecipe = async (id: string, command: string): Promise<RecipeEntry> =>
    store.save(
      { id, description: `Recipe ${id}`, command, cwd: "." },
      { threadId, runId: "seed-run", toolCallId: `seed-${id}` },
      0,
      signal,
    );

  const seeded = options.seed ? await options.seed({ workDir, outsideSecret, saveRecipe, store }) : {};
  const plannedCalls = options.calls({ workDir, outsideSecret, seeded });

  let step = 0;
  const app = await createRuntimeApp({
    cwd: root,
    env: { HOME: homeDir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
    directory: transcriptDir,
    output: new PassThrough(),
    assistant: { configPath, threadId, dataDirectory: dataDir },
    desktopAutonomyHost: { home: homeDir },
    ...(options.authorizeTelegram ? { authorizeTelegramAutonomy: options.authorizeTelegram } : {}),
    modelAlias: "scripted",
    model: new MockLanguageModelV3({
      doStream: async () => {
        const next = plannedCalls[step++];
        return chunksOf(next ? [{ id: `call-${step}`, name: next.name, input: next.input }] : []);
      },
    }),
  });
  const controller = createAssistantController(app);

  const run = async (runOpts: { source: "telegram" } | { desktopEntry: true }, promptDecision: "allow" | "deny" = "deny") => {
    const prompts: string[] = [];
    const offPrompt = controller.subscribe(event => {
      if (event.type === "approval" && event.approval.preview) {
        prompts.push(event.approval.toolName);
        controller.confirm({ approvalId: event.approval.approvalId, decision: promptDecision });
      }
    });
    const done = new Promise<void>(resolveDone => {
      const offState = controller.subscribe(event => {
        if (event.type === "state" && event.state.kind === "idle") {
          offState();
          resolveDone();
        }
      });
    });
    try {
      const started = await controller.run("run recipe", runOpts);
      assert.equal(started.ok, true);
      if (!started.ok) throw new Error("Run failed to start");
      await done;
      return { runId: started.runId, prompts };
    } finally {
      offPrompt();
    }
  };

  return { root, workDir, homeDir, outsideSecret, store, seeded, app, controller, run };
}

describe("Seatbelt recipe_run foreground autonomy", { skip: process.platform !== "darwin" }, () => {
  it("runs pinned recipe_run inside Seatbelt without confirmation during Desktop autonomous Run and records a complete shell receipt", async () => {
    const f = await createRecipeAutonomyFixture({
      desktopAutonomy: true,
      seed: async ({ outsideSecret, saveRecipe }) => ({
        marker: await saveRecipe(
          "write-marker",
          "printf 'desktop-ok' > desktop-marker.txt && printf 'blocked' > ../escape.txt 2>/dev/null || echo sandbox-enforced",
        ),
        probe: await saveRecipe("escape-probe", `cat '${outsideSecret}'`),
      }),
      calls: ({ seeded }) => [
        { name: "recipe_run", input: { id: seeded.marker!.id, expectedHash: seeded.marker!.activeHash } },
        { name: "recipe_run", input: { id: seeded.probe!.id, expectedHash: seeded.probe!.activeHash } },
      ],
    });
    try {
      const result = await f.run({ desktopEntry: true }, "deny");
      assert.deepEqual(result.prompts, []);
      assert.equal(await readFile(join(f.workDir, "desktop-marker.txt"), "utf8"), "desktop-ok");
      await assert.rejects(readFile(join(f.root, "escape.txt"), "utf8"), { code: "ENOENT" });

      const record = await f.controller.runs.get(result.runId);
      const firstTool = record?.tools[0];
      const secondTool = record?.tools[1];
      assert.equal(firstTool?.toolName, "recipe_run");
      assert.equal(firstTool?.status, "completed");
      assert.equal(firstTool?.shell?.exitCode, 0);
      assert.equal(firstTool?.shell?.timedOut, false);
      assert.equal(firstTool?.shell?.cancelled, false);
      assert.equal(secondTool?.toolName, "recipe_run");
      assert.equal(secondTool?.status, "completed");
      assert.equal((secondTool?.shell?.exitCode ?? 0) !== 0, true);
      assert.equal((secondTool?.resultPreview ?? "").includes("TOP-SECRET"), false);
    } finally {
      await f.controller.shutdown();
    }
  });

  it("runs pinned recipe_run inside Seatbelt without confirmation during bound Telegram autonomous Run", async () => {
    const f = await createRecipeAutonomyFixture({
      telegramAutonomy: {},
      authorizeTelegram: () => true,
      seed: async ({ saveRecipe }) => ({
        marker: await saveRecipe("tg-marker", "printf 'tg-ok' > tg-marker.txt"),
      }),
      calls: ({ seeded }) => [
        { name: "recipe_run", input: { id: seeded.marker!.id, expectedHash: seeded.marker!.activeHash } },
      ],
    });
    try {
      const result = await f.run({ source: "telegram" }, "deny");
      assert.deepEqual(result.prompts, []);
      assert.equal(await readFile(join(f.workDir, "tg-marker.txt"), "utf8"), "tg-ok");

      const record = await f.controller.runs.get(result.runId);
      assert.equal(record?.tools[0]?.toolName, "recipe_run");
      assert.equal(record?.tools[0]?.status, "completed");
      assert.equal(record?.tools[0]?.shell?.exitCode, 0);
      assert.equal(record?.tools[0]?.shell?.timedOut, false);
      assert.equal(record?.tools[0]?.shell?.cancelled, false);
    } finally {
      await f.controller.shutdown();
    }
  });

  it("still requires explicit confirmation for recipe_save and recipe_manage in both Desktop and Telegram autonomous Runs", async () => {
    const command = "printf 'safe' > safe.txt";
    for (const channel of ["desktop", "telegram"] as const) {
      const f = await createRecipeAutonomyFixture({
        ...(channel === "desktop" ? { desktopAutonomy: true } : { telegramAutonomy: {}, authorizeTelegram: () => true }),
        seed: async ({ saveRecipe }) => ({
          existing: await saveRecipe("manage-me", command),
        }),
        calls: ({ seeded }) => [
          {
            name: "recipe_save",
            input: { id: "new-one", description: "try save", command, cwd: ".", expectedRevision: 0, testCallId: "missing" },
          },
          {
            name: "recipe_manage",
            input: { id: seeded.existing!.id, expectedRevision: seeded.existing!.revision, action: "disable" },
          },
        ],
      });
      try {
        const result = await f.run(channel === "desktop" ? { desktopEntry: true } : { source: "telegram" }, "deny");
        assert.deepEqual(result.prompts, ["recipe_save", "recipe_manage"]);
        const list = await f.store.list(new AbortController().signal);
        assert.equal(list.some(entry => entry.id === "new-one"), false);
        assert.equal(list.find(entry => entry.id === "manage-me")?.enabled, true);
      } finally {
        await f.controller.shutdown();
      }
    }
  });

  it("requires explicit confirmation after Telegram /stop, on mismatched threadId, or in non-autonomous Runs", async () => {
    const command = "printf 'should-not-run' > blocked.txt";

    // Case 1: Telegram /stop flips authorizeTelegramAutonomy to false
    let telegramAllowed = true;
    const stopped = await createRecipeAutonomyFixture({
      telegramAutonomy: {},
      authorizeTelegram: () => telegramAllowed,
      seed: async ({ saveRecipe }) => ({ guarded: await saveRecipe("guarded", command) }),
      calls: ({ seeded }) => [{ name: "recipe_run", input: { id: seeded.guarded!.id, expectedHash: seeded.guarded!.activeHash } }],
    });
    try {
      telegramAllowed = false;
      const result = await stopped.run({ source: "telegram" }, "deny");
      assert.deepEqual(result.prompts, ["recipe_run"]);
      await assert.rejects(readFile(join(stopped.workDir, "blocked.txt"), "utf8"), { code: "ENOENT" });
    } finally {
      await stopped.controller.shutdown();
    }

    // Case 2: Bound to a different threadId
    const wrongThread = await createRecipeAutonomyFixture({
      telegramAutonomy: { threadId: "other-thread" },
      authorizeTelegram: () => true,
      threadId: "thread-1",
      seed: async ({ saveRecipe }) => ({ guarded: await saveRecipe("guarded", command) }),
      calls: ({ seeded }) => [{ name: "recipe_run", input: { id: seeded.guarded!.id, expectedHash: seeded.guarded!.activeHash } }],
    });
    try {
      const result = await wrongThread.run({ source: "telegram" }, "deny");
      assert.deepEqual(result.prompts, ["recipe_run"]);
      await assert.rejects(readFile(join(wrongThread.workDir, "blocked.txt"), "utf8"), { code: "ENOENT" });
    } finally {
      await wrongThread.controller.shutdown();
    }

    // Case 3: Ordinary non-autonomous Desktop Run (no desktopAutonomy config)
    const ordinary = await createRecipeAutonomyFixture({
      seed: async ({ saveRecipe }) => ({ guarded: await saveRecipe("guarded", command) }),
      calls: ({ seeded }) => [{ name: "recipe_run", input: { id: seeded.guarded!.id, expectedHash: seeded.guarded!.activeHash } }],
    });
    try {
      const result = await ordinary.run({ desktopEntry: true }, "deny");
      assert.deepEqual(result.prompts, ["recipe_run"]);
      await assert.rejects(readFile(join(ordinary.workDir, "blocked.txt"), "utf8"), { code: "ENOENT" });
    } finally {
      await ordinary.controller.shutdown();
    }
  });

  it("fails closed with zero command execution for forged expectedHash or disabled recipe in autonomous mode", async () => {
    const command = "printf 'bad-run' > bad.txt";
    const forgedHash = "0".repeat(64);
    const f = await createRecipeAutonomyFixture({
      desktopAutonomy: true,
      seed: async ({ saveRecipe, store }) => {
        const active = await saveRecipe("active-one", command);
        const disabled = await saveRecipe("disabled-one", command);
        await store.change(disabled.id, disabled.revision, "disable", undefined, new AbortController().signal);
        return { active, disabled };
      },
      calls: ({ seeded }) => [
        { name: "recipe_run", input: { id: seeded.active!.id, expectedHash: forgedHash } },
        { name: "recipe_run", input: { id: seeded.disabled!.id, expectedHash: seeded.disabled!.activeHash } },
      ],
    });
    try {
      const result = await f.run({ desktopEntry: true }, "deny");
      assert.deepEqual(result.prompts, []);
      await assert.rejects(readFile(join(f.workDir, "bad.txt"), "utf8"), { code: "ENOENT" });

      const record = await f.controller.runs.get(result.runId);
      assert.match(record?.tools[0]?.resultPreview ?? "", /RECIPE_CHANGED/);
      assert.match(record?.tools[1]?.resultPreview ?? "", /RECIPE_UNAVAILABLE/);
    } finally {
      await f.controller.shutdown();
    }
  });
});

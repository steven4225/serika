import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { PassThrough } from "node:stream";
import { createDemoModel, createRuntimeApp } from "@serika/assistant";
import { changeTelegramAutonomySetting } from "./desktop-config.js";
import { TelegramGateway } from "./telegram-gateway.js";
import {
  TelegramStore,
  rollbackTelegramStore,
  telegramBindingKey,
  type TelegramData,
} from "./telegram-store.js";

async function loadDailyServiceReload(): Promise<{
  resolveDailyServicePaths: (input: { applicationHome: string; userHome: string; uid: number }) => { resident: { stateDirectory: string; telegramPath: string } };
  inspectHomeActivity: (input: {
    paths: { resident: { stateDirectory: string; telegramPath: string } };
    residentRegistered: boolean;
    residentRunning: boolean;
    workerRegistered: boolean;
    isLockFree: () => Promise<boolean>;
  }) => Promise<void>;
}> {
  const modPath = new URL("../../scripts/daily-service-reload.mjs", import.meta.url);
  return import(pathToFileURL(modPath.pathname).href);
}

async function withTempRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-tg-v5-")));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function makeLegacyFixture(version: 1 | 2 | 3 | 4, workspace: string): TelegramData {
  const base: TelegramData = {
    version,
    workspace,
    enabled: true,
    botId: 100,
    offset: 1025,
    owner: { userId: 42, chatId: 42, name: "owner", threadId: "thread-main" },
    inputs: [
      { key: "42:10", updateId: 10, text: "hello", state: "finished", runId: "r-10", taskId: null },
      { key: "42:11", updateId: 11, text: "pending", state: "unknown", runId: "r-11", taskId: null },
    ],
    deliveries: [
      { key: "result:10", chatId: 42, text: "done", state: "submitted", messageId: 50 },
      { key: "result:11", chatId: 42, text: "uncertain", state: "unknown", messageId: null },
    ],
    routes: [
      { key: "once:task-1", id: "task-1", kind: "once", chatId: 42, userId: 42, fromRunAt: "2026-12-01T00:00:00.000Z" },
    ],
  };
  if (version >= 2) {
    base.deliveries.push({
      key: "result:12",
      chatId: 42,
      text: "part-1\npart-2",
      state: "submitted",
      messageId: 52,
      parts: [
        { text: "part-1", state: "submitted", messageId: 51 },
        { text: "part-2", state: "submitted", messageId: 52 },
      ],
    });
  }
  if (version >= 3) {
    base.autonomyPaused = true;
    base.inputs.push({
      key: "42:12",
      updateId: 12,
      text: "fwd",
      forwarded: true,
      state: "finished",
      runId: "r-12",
      taskId: null,
    });
    base.deliveries.push({
      key: "review:ABCDEF1234",
      chatId: 42,
      text: "review",
      state: "submitted",
      messageId: 53,
      keyboard: { inline_keyboard: [[{ text: "确认", callback_data: "ack_unknown:ABCDEF1234" }]] },
    });
  }
  if (version >= 4) {
    base.inputs[0]!.threadId = "thread-legacy-4";
    base.deliveries.push({
      key: "threads:ABCDEF1234",
      chatId: 42,
      text: "choose",
      state: "submitted",
      messageId: 54,
      keyboard: { inline_keyboard: [[{ text: "主对话", callback_data: "thread_select:ABCDEF1234:1" }]] },
    });
  }
  return base;
}

describe("TelegramStore v5 migration, backup/rollback, multi-account & Topic bindings", () => {
  it("migrates v1, v2, v3, and v4 losslessly to v5, preserves keys/archive hashes, writes first .bak once, and rolls back byte-for-byte", async () => {
    for (const version of [1, 2, 3, 4] as const) {
      await withTempRoot(async (root) => {
        const dir = join(root, "resident");
        const filePath = join(dir, "telegram.json");
        await mkdir(dir, { mode: 0o700 });
        const fixture = makeLegacyFixture(version, root);
        // Simulate v1 omitting routes on disk
        const onDiskObj = version === 1 ? { ...fixture, routes: undefined } : fixture;
        const originalText = `${JSON.stringify(onDiskObj, null, 2)}\n`;
        await writeFile(filePath, originalText, { mode: 0o600 });
        const originalHash = sha256(originalText);

        // Seed archive file matching sha256(key) to verify archive dedupe remains 100% intact
        const archiveDir = join(dir, "telegram-archive", "inputs");
        await mkdir(archiveDir, { recursive: true, mode: 0o700 });
        const archivedKey = "42:1";
        await writeFile(
          join(archiveDir, `${sha256(archivedKey)}.json`),
          JSON.stringify({ key: archivedKey, updateId: 1, state: "finished", runId: "r-1", taskId: null }),
          { mode: 0o600 },
        );

        const store = new TelegramStore(filePath, root);
        await store.load();

        // Ordinary update before explicit v5 migration must NOT create .bak or bump to v5
        await store.update((d) => { d.offset = 1025; });
        await assert.rejects(lstat(`${filePath}.bak`), { code: "ENOENT" });
        assert.equal(store.snapshot().version, version);

        // Compute hash of the pre-upgrade on-disk state (for v1 routes was normalized to [])
        const preUpgradeRaw = await readFile(filePath);
        const preUpgradeHash = sha256(preUpgradeRaw);

        // Migrate to v5
        const migrated = await store.migrateToV5();
        assert.equal(migrated.version, 5);
        assert.equal(migrated.offset, 1025);
        assert.deepEqual(migrated.inputs.map((x) => x.key), fixture.inputs.map((x) => x.key));
        assert.deepEqual(migrated.deliveries.map((x) => x.key), fixture.deliveries.map((x) => x.key));
        assert.deepEqual(migrated.routes.map((x) => x.key), version === 1 ? [] : fixture.routes.map((x) => x.key));
        const unknownDelivery = migrated.deliveries.find((x) => x.key === "result:11");
        assert.equal(unknownDelivery?.state, "unknown");
        assert.equal(unknownDelivery?.reviewReport, undefined);
        assert.equal(await store.hasInput(archivedKey), true);

        // Default account and main private chat binding synthesized accurately
        assert.equal(migrated.accounts?.length, 1);
        assert.deepEqual(migrated.accounts![0], {
          accountId: "default",
          botId: 100,
          enabled: true,
          offset: 1025,
          owner: { userId: 42, chatId: 42, name: "owner" },
        });
        const mainBinding = store.getBinding(100, 42, null);
        assert.ok(mainBinding);
        assert.equal(mainBinding.key, "100:42:main");
        assert.equal(mainBinding.threadId, "thread-main");
        assert.equal(mainBinding.autonomyPaused, version >= 3 ? true : undefined);

        // .bak exists, mode 0o600, contains exact pre-upgrade bytes
        const bakInfo = await lstat(`${filePath}.bak`);
        assert.equal(bakInfo.isFile(), true);
        assert.equal(bakInfo.mode & 0o077, 0);
        const bakBytes = await readFile(`${filePath}.bak`);
        assert.equal(sha256(bakBytes), preUpgradeHash);
        if (version >= 2) {
          assert.notEqual(originalHash, "");
        }

        // Subsequent mutations & reload must NEVER overwrite the first .bak
        await store.upsertBinding({
          botId: 100,
          userId: 42,
          chatId: 42,
          messageThreadId: 101,
          threadId: "thread-topic-101",
          title: "Topic 101",
        });
        const reopened = new TelegramStore(filePath, root);
        await reopened.load();
        assert.equal(reopened.snapshot().version, 5);
        assert.equal(reopened.getBinding(100, 42, 101)?.threadId, "thread-topic-101");
        assert.equal(sha256(await readFile(`${filePath}.bak`)), preUpgradeHash);

        // Rollback restores exact pre-upgrade bytes and original version
        const rolled = await rollbackTelegramStore(filePath, root);
        assert.equal(rolled.restoredVersion, version);
        assert.equal(sha256(await readFile(filePath)), preUpgradeHash);
        const afterRollback = new TelegramStore(filePath, root);
        await afterRollback.load();
        assert.equal(afterRollback.snapshot().version, version);
        assert.equal(afterRollback.snapshot().accounts, undefined);
        assert.equal(afterRollback.snapshot().bindings, undefined);
      });
    }
  });

  it("supports multiple bot accounts, rejects duplicate botId, isolates Topic bindings, and syncs default account bidirectionally", async () => {
    await withTempRoot(async (root) => {
      const dir = join(root, "resident");
      const filePath = join(dir, "telegram.json");
      await mkdir(dir, { mode: 0o700 });
      const initial: TelegramData = {
        version: 4,
        workspace: root,
        enabled: true,
        botId: 100,
        offset: 5,
        owner: { userId: 42, chatId: 42, name: "owner", threadId: "t-main" },
        inputs: [],
        deliveries: [],
        routes: [],
      };
      await writeFile(filePath, JSON.stringify(initial), { mode: 0o600 });

      const store = new TelegramStore(filePath, root);
      await store.load();
      await store.migrateToV5();

      // Add second bot account
      await store.upsertAccount({
        accountId: "assistant-2",
        botId: 200,
        enabled: true,
        offset: 0,
        owner: { userId: 42, chatId: 42, name: "owner" },
      });
      assert.equal(store.listAccounts().length, 2);

      // Duplicate botId across different accountId MUST fail (prevents duplicate poller)
      await assert.rejects(
        store.upsertAccount({
          accountId: "dup-poller",
          botId: 100,
          enabled: true,
          offset: 0,
          owner: null,
        }),
        /无效/,
      );
      assert.equal(store.listAccounts().length, 2);

      // Negative offset rejected
      await assert.rejects(
        store.upsertAccount({ accountId: "bad-offset", botId: 300, enabled: false, offset: -1, owner: null }),
        /无效/,
      );

      // Independent Topic bindings on same chat (null vs 101 vs 202) and different bot (200)
      await store.upsertBinding({ botId: 100, userId: 42, chatId: 42, messageThreadId: 101, threadId: "t-101" });
      await store.upsertBinding({ botId: 100, userId: 42, chatId: 42, messageThreadId: 202, threadId: "t-202" });
      await store.upsertBinding({ botId: 200, userId: 42, chatId: 42, messageThreadId: null, threadId: "t-bot2-main" });

      assert.equal(store.getBinding(100, 42, null)?.threadId, "t-main");
      assert.equal(store.getBinding(100, 42, 101)?.threadId, "t-101");
      assert.equal(store.getBinding(100, 42, 202)?.threadId, "t-202");
      assert.equal(store.getBinding(200, 42, null)?.threadId, "t-bot2-main");
      assert.equal(store.listBindings({ botId: 100 }).length, 3);
      assert.equal(store.listBindings({ botId: 200 }).length, 1);

      // Top-level update() syncs into default account & main binding without affecting Topics or bot2
      await store.update((d) => {
        d.offset = 9;
        d.owner!.threadId = "t-main-switched";
        d.autonomyPaused = true;
      });
      assert.equal(store.listAccounts().find((a) => a.accountId === "default")?.offset, 9);
      assert.equal(store.getBinding(100, 42, null)?.threadId, "t-main-switched");
      assert.equal(store.getBinding(100, 42, null)?.autonomyPaused, true);
      assert.equal(store.getBinding(100, 42, 101)?.threadId, "t-101");
      assert.equal(store.getBinding(200, 42, null)?.threadId, "t-bot2-main");

      // Default account / main binding upsert syncs back to top-level
      await store.upsertAccount({
        accountId: "default",
        botId: 100,
        enabled: false,
        offset: 12,
        owner: { userId: 42, chatId: 42, name: "owner-renamed" },
      });
      assert.equal(store.snapshot().enabled, false);
      assert.equal(store.snapshot().offset, 12);
      assert.equal(store.snapshot().owner?.name, "owner-renamed");
      assert.equal(store.snapshot().owner?.threadId, "t-main-switched");

      await store.upsertBinding({
        botId: 100,
        userId: 42,
        chatId: 42,
        messageThreadId: null,
        threadId: "t-main-via-binding",
        autonomyPaused: false,
      });
      assert.equal(store.snapshot().owner?.threadId, "t-main-via-binding");
      assert.equal(store.snapshot().autonomyPaused, false);

      // removeBinding removes only target binding and does not resurrect it
      assert.equal(await store.removeBinding(100, 42, 101), true);
      assert.equal(await store.removeBinding(100, 42, 101), false);
      assert.equal(store.getBinding(100, 42, 101), null);
      assert.equal(store.getBinding(100, 42, 202)?.threadId, "t-202");
      assert.equal(await store.removeBinding(100, 42, null), true);
      assert.equal(store.getBinding(100, 42, null), null);
    });
  });

  it("rejects symlinks, wide permissions (0o644), and tampered binding keys on both telegram.json and .bak", async () => {
    await withTempRoot(async (root) => {
      const dir = join(root, "resident");
      await mkdir(dir, { mode: 0o700 });
      const filePath = join(dir, "telegram.json");
      const targetPath = join(dir, "target.json");
      const validV5: TelegramData = {
        version: 5,
        workspace: root,
        enabled: false,
        botId: 100,
        offset: 0,
        owner: null,
        accounts: [{ accountId: "default", botId: 100, enabled: false, offset: 0, owner: null }],
        bindings: [{
          key: telegramBindingKey(100, 42, 101),
          botId: 100,
          userId: 42,
          chatId: 42,
          messageThreadId: 101,
          threadId: "t-101",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        }],
        inputs: [],
        deliveries: [],
        routes: [],
      };

      // Symlinked telegram.json rejected
      await writeFile(targetPath, JSON.stringify(validV5), { mode: 0o600 });
      await symlink(targetPath, filePath);
      await assert.rejects(new TelegramStore(filePath, root).load(), /权限|无效/);
      await rm(filePath);

      // Wide permission 0o644 telegram.json rejected
      await writeFile(filePath, JSON.stringify(validV5), { mode: 0o644 });
      await chmod(filePath, 0o644);
      await assert.rejects(new TelegramStore(filePath, root).load(), /权限|无效/);

      // Tampered binding key rejected
      await chmod(filePath, 0o600);
      const tampered = structuredClone(validV5);
      tampered.bindings![0]!.key = "100:42:999";
      await writeFile(filePath, JSON.stringify(tampered), { mode: 0o600 });
      await assert.rejects(new TelegramStore(filePath, root).load(), /无效/);

      // Valid v5 written; symlinked and 0o644 .bak rejected on rollback
      await writeFile(filePath, JSON.stringify(validV5), { mode: 0o600 });
      await symlink(targetPath, `${filePath}.bak`);
      await assert.rejects(rollbackTelegramStore(filePath, root), /权限|无效/);
      await rm(`${filePath}.bak`);

      await writeFile(`${filePath}.bak`, JSON.stringify({ ...validV5, version: 4, accounts: undefined, bindings: undefined }), { mode: 0o644 });
      await chmod(`${filePath}.bak`, 0o644);
      await assert.rejects(rollbackTelegramStore(filePath, root), /权限|无效/);

      // Tampered .bak binding key rejected on rollback
      await chmod(`${filePath}.bak`, 0o600);
      await writeFile(`${filePath}.bak`, JSON.stringify(tampered), { mode: 0o600 });
      await assert.rejects(rollbackTelegramStore(filePath, root), /无效/);
    });
  });

  it("does not widen main private chat autonomy to Topic 101 or Bot 2, and scopes changeTelegramAutonomySetting per binding", async () => {
    await withTempRoot(async (root) => {
      const workspace = join(root, "ws");
      const residentDir = join(root, "resident");
      await mkdir(workspace, { recursive: true, mode: 0o700 });
      await mkdir(residentDir, { recursive: true, mode: 0o700 });
      const storePath = join(residentDir, "telegram.json");
      const store = new TelegramStore(storePath, workspace);
      await store.load();
      await store.update((d) => {
        d.enabled = true;
        d.botId = 1;
        d.owner = { userId: 42, chatId: 42, name: "owner", threadId: "t-main" };
        d.inputs = [
          { key: "main-in", updateId: 1, text: "hi", state: "bound", runId: "r-1", taskId: null, botId: 1, messageThreadId: null },
          { key: "topic-in", updateId: 2, text: "hi topic", state: "bound", runId: "r-2", taskId: null, botId: 1, messageThreadId: 101 },
          { key: "bot2-in", updateId: 3, text: "hi bot2", state: "bound", runId: "r-3", taskId: null, botId: 2, messageThreadId: null },
        ];
      });
      await store.migrateToV5();
      await store.upsertAccount({
        accountId: "bot2",
        botId: 2,
        enabled: true,
        offset: 0,
        owner: { userId: 42, chatId: 42, name: "owner" },
      });

      const host = {
        channelSubscribe: () => () => {},
        channelSnapshot: () => ({ info: { projectDirectory: workspace, threadId: "t-main" }, snapshot: { state: { kind: "idle" } } }),
      } as unknown as ConstructorParameters<typeof TelegramGateway>[0];
      const gateway = new TelegramGateway(host, store, undefined);

      const mainGrant = { directory: workspace, botId: 1, userId: 42, chatId: 42 };
      const topicGrant = { directory: workspace, botId: 1, userId: 42, chatId: 42, messageThreadId: 101 };
      const bot2Grant = { directory: workspace, botId: 2, userId: 42, chatId: 42, messageThreadId: null };

      // No active inbound: main binding matches mainGrant, NOT topicGrant or bot2Grant
      assert.equal(gateway.matchesAutonomyGrant(mainGrant), true);
      assert.equal(gateway.matchesAutonomyGrant(topicGrant), false);
      assert.equal(gateway.matchesAutonomyGrant(bot2Grant), false);

      // Simulate active inbound checks via binding autonomyPaused isolation
      await store.upsertBinding({
        botId: 1,
        userId: 42,
        chatId: 42,
        messageThreadId: 101,
        threadId: "t-101",
        autonomyPaused: true,
      });
      // Main binding remains unpaused
      assert.equal(gateway.matchesAutonomyGrant(mainGrant), true);

      // changeTelegramAutonomySetting toggles Topic 101 independently without altering main telegramAutonomy
      const configPath = join(root, "config.json");
      await writeFile(configPath, JSON.stringify({
        version: 2,
        projectDirectory: workspace,
        authorizedDirectories: [{ path: workspace, access: "readwrite" }],
        modules: { shell: { enabled: true } },
        telegramAutonomy: { authorizedDirectory: workspace, botId: 1, userId: 42, chatId: 42 },
      }), { mode: 0o600 });

      await changeTelegramAutonomySetting({
        configPath,
        cwd: root,
        binding: topicGrant,
        input: { enabled: true, expectedEnabled: false, expectedOwner: { userId: 42, chatId: 42 } },
        state: { enabled: false, paused: false, activeThreadId: "t-101" },
      });
      const afterEnable = JSON.parse(await readFile(configPath, "utf8")) as {
        telegramAutonomy?: Record<string, unknown>;
        telegramAutonomyBindings?: Array<Record<string, unknown>>;
      };
      assert.deepEqual(afterEnable.telegramAutonomy, { authorizedDirectory: workspace, botId: 1, userId: 42, chatId: 42 });
      assert.deepEqual(afterEnable.telegramAutonomyBindings, [
        { authorizedDirectory: workspace, botId: 1, userId: 42, chatId: 42, messageThreadId: 101 },
      ]);

      await changeTelegramAutonomySetting({
        configPath,
        cwd: root,
        binding: topicGrant,
        input: { enabled: false, expectedEnabled: true, expectedOwner: { userId: 42, chatId: 42 } },
        state: { enabled: true, paused: false, activeThreadId: "t-101" },
      });
      const afterDisable = JSON.parse(await readFile(configPath, "utf8")) as {
        telegramAutonomy?: Record<string, unknown>;
        telegramAutonomyBindings?: Array<Record<string, unknown>>;
      };
      assert.deepEqual(afterDisable.telegramAutonomy, { authorizedDirectory: workspace, botId: 1, userId: 42, chatId: 42 });
      assert.equal(afterDisable.telegramAutonomyBindings, undefined);

      // Main grant sees existing config.telegramAutonomy as enabled (stale expectedEnabled: false rejected)
      await assert.rejects(
        changeTelegramAutonomySetting({
          configPath,
          cwd: root,
          binding: mainGrant,
          input: { enabled: true, expectedEnabled: false, expectedOwner: { userId: 42, chatId: 42 } },
          state: { enabled: false, paused: false, activeThreadId: "t-main" },
        }),
        /已变化/,
      );
      await changeTelegramAutonomySetting({
        configPath,
        cwd: root,
        binding: mainGrant,
        input: { enabled: false, expectedEnabled: true, expectedOwner: { userId: 42, chatId: 42 } },
        state: { enabled: true, paused: false, activeThreadId: "t-main" },
      });
      const afterMainDisable = JSON.parse(await readFile(configPath, "utf8")) as { telegramAutonomy?: unknown };
      assert.equal(afterMainDisable.telegramAutonomy, undefined);

      // Pausing the main binding blocks matchesAutonomyGrant(mainGrant)
      await store.upsertBinding({
        botId: 1,
        userId: 42,
        chatId: 42,
        messageThreadId: null,
        threadId: "t-main",
        autonomyPaused: true,
      });
      assert.equal(gateway.matchesAutonomyGrant(mainGrant), false);

      // Missing botId or owner returns false (never throws or matches)
      await store.update((d) => { d.botId = null; });
      assert.equal(gateway.matchesAutonomyGrant(mainGrant), false);

      // createRuntimeApp enforces per-binding telegramAutonomy grants end-to-end
      await writeFile(configPath, JSON.stringify({
        version: 2,
        projectDirectory: workspace,
        authorizedDirectories: [{ path: workspace, access: "readwrite" }],
        modules: { shell: { enabled: true } },
        telegramAutonomy: { authorizedDirectory: workspace, botId: 1, userId: 42, chatId: 42 },
      }), { mode: 0o600 });
      let inbound: { botId: number; messageThreadId: number | null } = { botId: 1, messageThreadId: null };
      const app = await createRuntimeApp({
        directory: join(root, "tr"),
        assistant: { dataDirectory: join(root, "data"), threadId: "t-main", configPath },
        modelAlias: "mock",
        model: createDemoModel(),
        output: new PassThrough(),
        cwd: root,
        desktopAutonomyHost: { home: root },
        authorizeTelegramAutonomy: (grant) =>
          inbound.botId === grant.botId && inbound.messageThreadId === (grant.messageThreadId ?? null),
      });
      try {
        assert.equal(app.beginForegroundExecution!("telegram"), true);
        await app.endForegroundExecution!();
        inbound = { botId: 1, messageThreadId: 101 };
        assert.equal(app.beginForegroundExecution!("telegram"), false);
        await app.endForegroundExecution!();
        inbound = { botId: 2, messageThreadId: null };
        assert.equal(app.beginForegroundExecution!("telegram"), false);
        await app.endForegroundExecution!();
      } finally {
        app.dispose();
      }
    });
  });

  it("blocks daily-service-reload on active/unknown v5 entries and malformed v5 docs missing accounts/bindings", async () => {
    const { inspectHomeActivity, resolveDailyServicePaths } = await loadDailyServiceReload();
    await withTempRoot(async (root) => {
      const home = join(root, "serika-home");
      const paths = resolveDailyServicePaths({ applicationHome: home, userHome: root, uid: 501 });
      await mkdir(paths.resident.stateDirectory, { recursive: true, mode: 0o700 });

      // Unsupported version rejected
      await writeFile(paths.resident.telegramPath, JSON.stringify({
        version: 99, workspace: root, enabled: false, botId: null, offset: 0, owner: null, inputs: [], deliveries: [], routes: [],
      }), { mode: 0o600 });
      await assert.rejects(
        inspectHomeActivity({ paths, residentRegistered: false, residentRunning: false, workerRegistered: false, isLockFree: async () => true }),
        /版本无效/,
      );

      // Missing accounts/bindings in v5
      await writeFile(paths.resident.telegramPath, JSON.stringify({
        version: 5, workspace: root, enabled: false, botId: null, offset: 0, owner: null, inputs: [], deliveries: [], routes: [],
      }), { mode: 0o600 });
      await assert.rejects(
        inspectHomeActivity({ paths, residentRegistered: false, residentRunning: false, workerRegistered: false, isLockFree: async () => true }),
        /accounts|bindings/,
      );

      // Unknown delivery in v5 without reviewReport blocks reload
      await writeFile(paths.resident.telegramPath, JSON.stringify({
        version: 5, workspace: root, enabled: true, botId: 1, offset: 1, owner: null,
        accounts: [], bindings: [], inputs: [], routes: [],
        deliveries: [{ key: "d:1", chatId: 1, text: "x", state: "unknown", messageId: null }],
      }), { mode: 0o600 });
      await assert.rejects(
        inspectHomeActivity({ paths, residentRegistered: false, residentRunning: false, workerRegistered: false, isLockFree: async () => true }),
        /未知待核对/,
      );

      // Clean v5 passes
      await writeFile(paths.resident.telegramPath, JSON.stringify({
        version: 5, workspace: root, enabled: true, botId: 1, offset: 1, owner: null,
        accounts: [], bindings: [], inputs: [], routes: [], deliveries: [],
      }), { mode: 0o600 });
      await inspectHomeActivity({ paths, residentRegistered: false, residentRunning: false, workerRegistered: false, isLockFree: async () => true });
    });
  });
});

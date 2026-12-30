import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExecutionRunRecord, PendingHerdrSelection, WorkTask } from "@serika/assistant";
import type { DirectoryAuthorization, DirectorySettingsInput } from "../shared/ui-contract.js";
import * as api from "./telegram-api.js";
import * as gateway from "./telegram-gateway.js";
import * as routing from "./telegram-routing.js";
import type { TelegramData, TelegramInbound } from "./telegram-store.js";

function makeInbound(overrides: Partial<TelegramInbound> & { text: string }): TelegramInbound {
  return {
    key: "42:1",
    updateId: 1,
    state: "received",
    runId: null,
    taskId: null,
    ...overrides,
  };
}

function makeHerdrSelection(selectionId = "sel-1"): PendingHerdrSelection {
  return {
    selectionId,
    candidates: [
      {
        candidateId: "cand-1",
        title: "Main Pi",
        status: "idle",
        target: {
          session: "main",
          paneId: "%1",
          terminalId: "term-1",
          authorizedDirectory: "/tmp/work",
        },
      },
    ],
  } as unknown as PendingHerdrSelection;
}

describe("telegram module split: re-export contracts", () => {
  it("re-exports identical public symbols from telegram-api and telegram-routing", () => {
    assert.equal(gateway.TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE, api.TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE);
    assert.equal(gateway.TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE, routing.TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE);
    assert.equal(gateway.TelegramApiError, api.TelegramApiError);
    assert.equal(gateway.createTelegramApi, api.createTelegramApi);
    assert.equal(gateway.telegramApprovalText, api.telegramApprovalText);
    assert.equal(gateway.telegramBoundedText, api.telegramBoundedText);
    assert.equal(gateway.telegramParts, api.telegramParts);
    assert.equal(gateway.telegramRunResult, api.telegramRunResult);
    assert.equal(gateway.TelegramDirectoryAuthorization, routing.TelegramDirectoryAuthorization);
    assert.equal(gateway.TelegramHerdrSelection, routing.TelegramHerdrSelection);
    assert.equal(typeof gateway.TelegramGateway, "function");
  });
});

describe("telegram-api: formatting, escaping, truncation and media classification", () => {
  it("escapes HTML special characters and splits oversized UTF-8 text without broken surrogates", () => {
    const unit = "测😀<tag>&\"val\" ";
    const longText = unit.repeat(700);
    const parts = api.telegramParts(longText, false);
    assert.ok(parts.length >= 2, `expected multi-part split, got ${parts.length}`);
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      assert.ok(part.length <= 4096, `part ${i} exceeded Telegram 4096 limit: ${part.length}`);
      assert.ok(part.startsWith(`${i + 1}/${parts.length}\n`), `missing part prefix on part ${i}`);
      assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(part), "found lone surrogate");
      assert.ok(!part.includes("<tag>"), "unescaped HTML tag leaked");
      assert.ok(part.includes("&lt;tag&gt;&amp;&quot;val&quot;"), "expected escaped HTML entities");
    }

    const bounded = api.telegramBoundedText("a".repeat(20) + "😀" + "b".repeat(20), 30, "[cut]");
    assert.ok(bounded.endsWith("[cut]"));
    assert.ok(bounded.length <= 30);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(bounded), "telegramBoundedText split surrogate pair");
  });

  it("restores task_write input.action Chinese labels and falls back safely for unknown actions", () => {
    const cases: [string, string][] = [
      ["create", "创建提醒"],
      ["repeat_create", "创建周期安排"],
      ["reschedule", "调整提醒时间"],
      ["cancel", "取消提醒"],
      ["repeat_pause", "暂停重复提醒"],
      ["repeat_resume", "恢复重复提醒"],
      ["repeat_cancel", "取消重复提醒"],
      ["ack", "确认任务结果"],
    ];
    for (const [action, label] of cases) {
      const card = api.telegramApprovalText("task_write", "预览内容", "AABBCCDDEE", { action });
      assert.ok(card.includes(`需要你确认 · ${label}`), `expected ${label} for action=${action}, got:\n${card}`);
    }
    const unknown = api.telegramApprovalText("task_write", "预览内容", "AABBCCDDEE", { action: "mystery_op" });
    assert.ok(unknown.includes("需要你确认 · 使用工具 task_write"));

    const reminderCard = api.telegramApprovalText(
      "task_write",
      "raw preview",
      "1122334455",
      {
        action: "create",
        arrangement: { kind: "reminder" },
        prompt: "喝水 " + "💧".repeat(310),
        runAt: "2026-12-30T10:00:00+08:00",
      },
      new Date("2026-12-30T09:00:00+08:00"),
    );
    assert.ok(reminderCard.includes("需要你确认 · 创建提醒"));
    assert.ok(reminderCard.includes("…（/details 查看完整内容）"));
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(reminderCard), "reminder clipping split surrogate pair");
  });

  it("marks unknown tool outcomes as uncertain and surfaces directory authorization usage", () => {
    const run = {
      runId: "run-1",
      threadId: "t-1",
      phase: "primary",
      status: "completed",
      tools: [
        { toolCallId: "c-1", toolName: "shell_exec", status: "unknown" },
        { toolCallId: "c-2", toolName: "write_file", status: "failed", errorCode: "PATH_OUTSIDE_WORKSPACE" },
      ],
    } as unknown as ExecutionRunRecord;
    const res = api.telegramRunResult({ run, text: "不应显示的正文", task: false });
    assert.equal(res.uncertain, true);
    assert.ok(res.body.includes("有工具操作的效果尚未确认；不会自动重做。"));
    assert.ok(!res.body.includes("不应显示的正文"));
    assert.ok(res.body.includes(api.TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE));
  });

  it("classifies inbound media and rejects oversized or unsupported attachments", () => {
    assert.equal(api.sanitizeAttachmentName("../../evil\x00name.txt", "fallback.txt"), "evilname.txt");
    const bigPhoto = api.classifyInboundMedia({
      message_id: 1,
      date: 0,
      chat: { id: 1, type: "private" },
      photo: [{ file_id: "p1", file_size: api.CHAT_ATTACHMENT_IMAGE_BYTES + 1, width: 100, height: 100 }],
    });
    assert.deepEqual(bigPhoto, { kind: "error", message: "图片大小超过 5 MiB 上限或无效，未下载或发送。" });

    const badDoc = api.classifyInboundMedia({
      message_id: 2,
      date: 0,
      chat: { id: 1, type: "private" },
      document: { file_id: "d1", file_name: "run.sh", mime_type: "application/x-sh", file_size: 10 },
    });
    assert.equal(badDoc?.kind, "error");

    const okDoc = api.classifyInboundMedia({
      message_id: 3,
      date: 0,
      chat: { id: 1, type: "private" },
      document: { file_id: "d2", file_name: "../notes/hello.md", mime_type: "application/octet-stream", file_size: 1024 },
    });
    assert.deepEqual(okDoc, {
      kind: "document",
      fileId: "d2",
      maxBytes: api.CHAT_ATTACHMENT_TEXT_BYTES,
      name: "hello.md",
      mediaType: "text/markdown",
    });
  });
});

describe("telegram-api: createTelegramApi error classification boundaries", () => {
  const validToken = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";

  it("rejects malformed bot tokens and invalid proxy URLs without direct fallback", () => {
    assert.throws(() => api.createTelegramApi("bad-token"), /格式无效/);
    assert.throws(
      () => api.createTelegramApi(validToken, fetch, { proxyUrl: "ftp://proxy.example:21" }),
      /不会回退直连/,
    );
    assert.throws(
      () => api.createTelegramApi(validToken, fetch, { proxyUrl: "http://proxy.example:8080/path" }),
      /不会回退直连/,
    );
  });

  it("classifies malformed JSON and network errors as unknown outcome", async () => {
    const badJsonApi = api.createTelegramApi(validToken, async () =>
      new Response("not-json{{{", { status: 200, headers: { "content-type": "application/json" } }),
    );
    await assert.rejects(
      () => badJsonApi.send(42, "hi", AbortSignal.timeout(1000)),
      (err: unknown) => err instanceof api.TelegramApiError && err.code === "INVALID_RESPONSE" && err.outcome === "unknown",
    );

    const missingIdApi = api.createTelegramApi(validToken, async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: "bad" } }), { status: 200 }),
    );
    await assert.rejects(
      () => missingIdApi.send(42, "hi", AbortSignal.timeout(1000)),
      (err: unknown) => err instanceof api.TelegramApiError && err.code === "INVALID_RESPONSE" && err.outcome === "unknown",
    );

    const netErrApi = api.createTelegramApi(validToken, async () => {
      throw new TypeError("socket hang up");
    });
    await assert.rejects(
      () => netErrApi.send(42, "hi", AbortSignal.timeout(1000)),
      (err: unknown) =>
        err instanceof api.TelegramApiError &&
        err.code === "NETWORK" &&
        err.outcome === "unknown" &&
        err.message.includes("网络请求未确认") &&
        err.message.includes("不会重发"),
    );
  });

  it("classifies 4xx errors as not_sent (with retryAfter cap) and 5xx as unknown", async () => {
    const rateLimited = api.createTelegramApi(validToken, async () =>
      new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 999 } }), { status: 429 }),
    );
    await assert.rejects(
      () => rateLimited.send(42, "hi", AbortSignal.timeout(1000)),
      (err: unknown) =>
        err instanceof api.TelegramApiError &&
        err.code === "429" &&
        err.outcome === "not_sent" &&
        err.retryAfter === 300 &&
        err.message === "Telegram 请求失败（429）。",
    );

    const serverErr = api.createTelegramApi(validToken, async () =>
      new Response(JSON.stringify({ ok: false, error_code: 502 }), { status: 502 }),
    );
    await assert.rejects(
      () => serverErr.send(42, "hi", AbortSignal.timeout(1000)),
      (err: unknown) => err instanceof api.TelegramApiError && err.code === "502" && err.outcome === "unknown",
    );

    const oversizedHtml = api.createTelegramApi(validToken, async () => {
      throw new Error("should not call network");
    });
    await assert.rejects(
      () => oversizedHtml.send(42, "x".repeat(4097), AbortSignal.timeout(1000), "HTML"),
      (err: unknown) => err instanceof api.TelegramApiError && err.code === "INVALID_PART" && err.outcome === "not_sent",
    );
  });

  it("rejects path traversal and invalid file IDs before downloading", async () => {
    const traversalApi = api.createTelegramApi(validToken, async () =>
      new Response(JSON.stringify({ ok: true, result: { file_path: "../etc/passwd", file_size: 10 } }), { status: 200 }),
    );
    await assert.rejects(
      () => traversalApi.downloadFile!("valid-id", 100, AbortSignal.timeout(1000)),
      (err: unknown) => err instanceof api.TelegramApiError && err.code === "INVALID_FILE_PATH" && err.outcome === "not_sent",
    );
    await assert.rejects(
      () => traversalApi.downloadFile!("bad\nid", 100, AbortSignal.timeout(1000)),
      (err: unknown) => err instanceof api.TelegramApiError && err.code === "INVALID_FILE_ID" && err.outcome === "not_sent",
    );
  });
});

describe("telegram-routing: guards against cross-user, expired and forged callback tokens", () => {
  it("classifies control delivery and transient keyboard keys accurately", () => {
    for (const key of ["approval:a:1", "selection:s:1", "directory:d", "proposal:p", "review:r", "threads:t", "task_paused:x"]) {
      assert.equal(routing.isControlDelivery(key), true, `expected control delivery: ${key}`);
    }
    for (const key of ["input:42:1", "result:42:1", "scheduled:1", "binding:t1"]) {
      assert.equal(routing.isControlDelivery(key), false, `expected non-control delivery: ${key}`);
    }
    for (const key of ["selection:s:1", "result:42:1", "task_paused:x"]) {
      assert.equal(routing.isTransientKeyboardKey(key), true, `expected transient keyboard: ${key}`);
    }
    for (const key of ["approval:a:1", "directory:d", "proposal:p", "input:42:1"]) {
      assert.equal(routing.isTransientKeyboardKey(key), false, `expected non-transient keyboard: ${key}`);
    }
  });

  it("enforces owner/thread/idle/expiry and submitted callback card checks", () => {
    const owner = { userId: 10, chatId: 100, name: "Owner", threadId: "t-1" };
    const permit = routing.createOwnerPermit({ owner, threadId: "t-1", now: 1000, extra: { tag: "x" } });
    assert.equal(routing.ownerMatchesPermit({ owner, permit, activeThreadId: "t-1", now: 1001, requireIdle: true, isIdle: true }), true);
    // Cross-user / cross-chat / cross-thread / expired / busy
    assert.equal(
      routing.ownerMatchesPermit({ owner: { ...owner, userId: 99 }, permit, activeThreadId: "t-1", now: 1001 }),
      false,
    );
    assert.equal(
      routing.ownerMatchesPermit({ owner: { ...owner, chatId: 999 }, permit, activeThreadId: "t-1", now: 1001 }),
      false,
    );
    assert.equal(routing.ownerMatchesPermit({ owner, permit, activeThreadId: "t-2", now: 1001 }), false);
    assert.equal(routing.ownerMatchesPermit({ owner, permit, activeThreadId: "t-1", now: permit.expires }), false);
    assert.equal(
      routing.ownerMatchesPermit({ owner, permit, activeThreadId: "t-1", now: 1001, requireIdle: true, isIdle: false }),
      false,
    );

    const cardInput = makeInbound({ text: "allow", callback: { id: "cb-1", messageId: 55 } });
    assert.equal(
      routing.isValidCallbackCard(
        [{ key: "approval:a:1", chatId: 100, text: "x", state: "submitted", messageId: 55 }],
        cardInput,
        "approval:a:1",
      ),
      true,
    );
    assert.equal(
      routing.isValidCallbackCard(
        [{ key: "approval:a:1", chatId: 100, text: "x", state: "submitted", messageId: 56 }],
        cardInput,
        "approval:a:1",
      ),
      false,
    );
    assert.equal(
      routing.isValidCallbackCard(
        [{ key: "approval:a:1", chatId: 100, text: "x", state: "pending", messageId: 55 }],
        cardInput,
        "approval:a:1",
      ),
      false,
    );
  });

  it("rejects forged, expired and changed-owner tokens in TelegramHerdrSelection", async () => {
    let now = 1_000;
    let owner = { threadId: "t-1", userId: 10, chatId: 100 };
    const sent: { key: string; chatId: number; text: string; code: string }[] = [];
    const chosen: unknown[] = [];

    const guard = new routing.TelegramHerdrSelection({
      current: () => ({ runId: "run-1", owner, selection: makeHerdrSelection("sel-1") }),
      now: () => now,
      choose: (input) => {
        chosen.push(input);
        return { accepted: true };
      },
      send: async (key, chatId, text) => {
        const code = key.split(":")[2]!;
        sent.push({ key, chatId, text, code });
        return "submitted";
      },
    });

    await guard.publish("sel-1");
    assert.equal(sent.length, 1);
    const code = sent[0]!.code;
    assert.equal(guard.deliveryIsLive(sent[0]!.key, 100), true);
    assert.equal(guard.deliveryIsLive(sent[0]!.key, 999), false);

    // Forged token
    const forged = guard.resolve("选择 0000000000 1");
    assert.ok(forged?.includes("过期、已处理或不属于当前执行"));
    assert.equal(chosen.length, 0);

    // Cross-user context change invalidates permit fingerprint
    owner = { threadId: "t-1", userId: 20, chatId: 100 };
    assert.equal(guard.deliveryIsLive(sent[0]!.key, 100), false);
    const crossUser = guard.resolve(`选择 ${code} 1`);
    assert.ok(crossUser?.includes("过期、已处理或不属于当前执行"));
    assert.equal(chosen.length, 0);

    // Restore owner and expire permit
    owner = { threadId: "t-1", userId: 10, chatId: 100 };
    now += 5 * 60_000 + 1;
    assert.equal(guard.deliveryIsLive(sent[0]!.key, 100), false);
    assert.ok(guard.resolve(`选择 ${code} 1`)?.includes("过期、已处理或不属于当前执行"));
    assert.equal(chosen.length, 0);
  });

  it("rejects forged callback token, mismatched messageId, cross-user/expiry and symlink in TelegramDirectoryAuthorization", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-tg-split-")));
    try {
      const targetDir = join(root, "allowed-sub");
      const linkDir = join(root, "sym-sub");
      await mkdir(targetDir);
      await symlink(targetDir, linkDir);
      await writeFile(join(root, "plain.txt"), "x");

      let now = 10_000;
      let savedDirs: DirectoryAuthorization[] = [];
      let saveCalls = 0;
      const sent: { key: string; text: string }[] = [];
      const data: Pick<TelegramData, "enabled" | "botId" | "owner" | "deliveries"> = {
        enabled: true,
        botId: 77,
        owner: { userId: 10, chatId: 100, name: "Owner", threadId: "t-1" },
        deliveries: [],
      };
      const auth = new routing.TelegramDirectoryAuthorization({
        current: () => ({
          data,
          info: {
            threadId: "t-1",
            projectDirectory: root,
            authorizedDirectories: savedDirs,
            configPath: join(root, "config.json"),
          },
          idle: true,
        }),
        now: () => now,
        save: async (input: DirectorySettingsInput) => {
          saveCalls += 1;
          savedDirs = input.directories.map((d) => ({ ...d }));
        },
        send: async (key, chatId, text) => {
          sent.push({ key, text });
          data.deliveries.push({ key, chatId, text, state: "submitted", messageId: 701 });
          return "submitted";
        },
      });

      // Symlink must be refused before issuing a permit
      await auth.handle(makeInbound({ key: "42:10", updateId: 10, text: `授权目录 只读 ${linkDir}` }));
      assert.equal(sent.some((s) => s.key.startsWith("directory:")), false);
      assert.ok(sent.at(-1)?.text.includes("符号链接"));

      // Real directory issues confirmation card
      await auth.handle(makeInbound({ key: "42:11", updateId: 11, text: `授权目录 只读 ${targetDir}` }));
      const card = sent.find((s) => s.key.startsWith("directory:"));
      assert.ok(card, "expected directory confirmation card");
      assert.notEqual(card.key.split(":")[1], "DEADBEEF00");

      // Forged callback token rejected
      await auth.handle(
        makeInbound({
          key: "callback:forged",
          updateId: 12,
          text: "directory_allow DEADBEEF00",
          callback: { id: "forged", messageId: 701 },
        }),
      );
      assert.equal(saveCalls, 0);

      // Re-issue card because invalid decision cleared permit
      await auth.handle(makeInbound({ key: "42:12", updateId: 12, text: `授权目录 只读 ${targetDir}` }));
      const card2 = data.deliveries.filter((d) => d.key.startsWith("directory:")).at(-1)!;
      const code2 = card2.key.split(":")[1]!;

      // Wrong messageId rejected without saving
      await auth.handle(
        makeInbound({
          key: "callback:wrong-msg",
          updateId: 13,
          text: `directory_allow ${code2}`,
          callback: { id: "wrong-msg", messageId: 999 },
        }),
      );
      assert.equal(saveCalls, 0);

      // Cross-user change invalidates live permit
      data.owner = { userId: 20, chatId: 100, name: "Other", threadId: "t-1" };
      assert.equal(auth.deliveryIsLive(card2.key, 100), false);
      data.owner = { userId: 10, chatId: 100, name: "Owner", threadId: "t-1" };

      // Valid matching callback saves and verifies
      await auth.handle(
        makeInbound({
          key: "callback:ok",
          updateId: 14,
          text: `directory_allow ${code2}`,
          callback: { id: "ok", messageId: 701 },
        }),
      );
      assert.equal(saveCalls, 1);
      assert.deepEqual(savedDirs, [{ path: targetDir, access: "read" }]);

      // Expired permit rejected
      await auth.handle(makeInbound({ key: "42:15", updateId: 15, text: `授权目录 读写 ${targetDir}` }));
      const card3 = data.deliveries.filter((d) => d.key.startsWith("directory:")).at(-1)!;
      const code3 = card3.key.split(":")[1]!;
      now += 5 * 60_000 + 1;
      await auth.handle(
        makeInbound({
          key: "callback:expired",
          updateId: 16,
          text: `directory_allow ${code3}`,
          callback: { id: "expired", messageId: 701 },
        }),
      );
      assert.equal(saveCalls, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("formats work task accept and paused cards cleanly", () => {
    const task = {
      id: "task-1",
      revision: 3,
      acceptance: [
        { required: true, method: "automatic", status: "passed" },
        { required: true, method: "automatic", status: "failed" },
      ],
      delivery: {
        summary: "已完成改动",
        artifactRefs: ["a.ts", "b.ts"],
        unresolved: ["待人工抽检"],
      },
    } as unknown as WorkTask;
    const accept = routing.formatWorkTaskCardText(task, "accept", "A1B2C3D4E5");
    assert.ok(accept.includes("任务已交付，待你验收。"));
    assert.ok(accept.includes("自动检查：已通过 1/2 项"));
    assert.ok(accept.includes("验收 A1B2C3D4E5"));

    const paused = routing.formatWorkTaskCardText(task, "paused", "A1B2C3D4E5", "等待补充");
    assert.ok(paused.includes("任务已暂停，可继续执行。"));
    assert.ok(paused.includes("等待补充"));
  });
});

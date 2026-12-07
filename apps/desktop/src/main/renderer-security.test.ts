import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { IPC_FORWARDS, forwardChannel } from "../shared/ipc-forwards.js";
import {
  exposeInAuthorizedRenderer,
  isAllowedRendererUrl,
  rendererUrlArgument,
} from "../shared/renderer-origin.js";
import { IPC } from "../shared/ui-contract.js";
import { registerForwardedIpc } from "./ipc-forwards.js";
import {
  createTrustedIpcMain,
  installWindowNavigationGuards,
  isDevRendererServerAllowed,
  resolveAllowedRendererTarget,
  type IpcSenderEventLike,
  type NavigationEventLike,
  type NavigationGuardWebContents,
  type SenderFrameLike,
} from "./renderer-security.js";
import type { RuntimeOwnership } from "./runtime-ownership.js";

function createFakeWebContents() {
  const listeners = new Map<string, (...args: any[]) => void>();
  const webContents: NavigationGuardWebContents = {
    on(event: string, listener: (...args: any[]) => void) {
      listeners.set(event, listener);
      return webContents;
    },
  };
  return {
    webContents,
    emitAttachWebview(): boolean {
      let prevented = false;
      const handler = listeners.get("will-attach-webview");
      assert.ok(handler, "will-attach-webview listener must be installed");
      handler({ preventDefault: () => { prevented = true; } });
      return prevented;
    },
    emitNavigation(kind: "will-navigate" | "will-redirect", url: string, useLegacyArgOnly = false): boolean {
      let prevented = false;
      const handler = listeners.get(kind);
      assert.ok(handler, `${kind} listener must be installed`);
      const event: NavigationEventLike = useLegacyArgOnly
        ? { preventDefault: () => { prevented = true; } }
        : { url, preventDefault: () => { prevented = true; } };
      handler(event, url);
      return prevented;
    },
  };
}

function topFrame(url: string, overrides: Partial<SenderFrameLike> = {}): SenderFrameLike {
  const frame: SenderFrameLike = {
    url,
    detached: false,
    parent: null,
    ...overrides,
  };
  if (!("top" in overrides)) {
    (frame as { top?: unknown }).top = frame;
  }
  return frame;
}

describe("renderer navigation, preload exposure, and IPC senderFrame guards", () => {
  it("blocks external, cross-origin, local-file, blob, and webview navigations in dev mode while allowing same-origin URLs", () => {
    const target = resolveAllowedRendererTarget({
      allowDevServerUrl: true,
      envRendererUrl: "http://localhost:5173",
      rendererHtmlPath: "/unused/out/renderer/index.html",
    });
    assert.equal(target.kind, "url");
    const harness = createFakeWebContents();
    installWindowNavigationGuards(harness.webContents, target.allowedUrl);

    assert.equal(harness.emitAttachWebview(), true);

    for (const allowed of [
      "http://localhost:5173/",
      "http://localhost:5173/index.html?view=chat#composer",
    ]) {
      assert.equal(harness.emitNavigation("will-navigate", allowed), false, allowed);
      assert.equal(harness.emitNavigation("will-redirect", allowed, true), false, allowed);
    }

    for (const blocked of [
      "https://evil.example/phish",
      "http://localhost:5174/",
      "http://127.0.0.1:5173/",
      "https://localhost:5173/",
      "http://user:secret@localhost:5173/",
      "blob:http://localhost:5173/550e8400-e29b-41d4-a716-446655440000",
      "file:///Users/victim/Downloads/dropped.html",
      "file:///unused/out/renderer/index.html",
      "data:text/html,<script>window.runloom</script>",
      "about:blank",
      "javascript:alert(1)",
      "",
      "not a valid url",
    ]) {
      assert.equal(harness.emitNavigation("will-navigate", blocked), true, `will-navigate should block ${blocked}`);
      assert.equal(harness.emitNavigation("will-redirect", blocked), true, `will-redirect should block ${blocked}`);
      assert.equal(harness.emitNavigation("will-navigate", blocked, true), true, `legacy will-navigate should block ${blocked}`);
    }
  });

  it("canonicalizes production file:// renderer target and blocks dropped local HTML, traversal, and remote UNC file URLs", async () => {
    const root = await mkdtemp(join(tmpdir(), "serika-renderer-guard-"));
    try {
      const realOut = join(root, "real-out", "renderer");
      await mkdir(realOut, { recursive: true });
      const htmlPath = join(realOut, "index.html");
      await writeFile(htmlPath, "<!doctype html><title>Serika</title>");
      const symlinkedOut = join(root, "linked-out");
      await symlink(join(root, "real-out"), symlinkedOut, "dir");

      const target = resolveAllowedRendererTarget({
        allowDevServerUrl: false,
        envRendererUrl: "https://evil.example/hijack",
        rendererHtmlPath: join(symlinkedOut, "renderer", "index.html"),
      });
      assert.equal(target.kind, "file");
      const canonicalHtml = await realpath(htmlPath);
      const expectedFileUrl = pathToFileURL(canonicalHtml).href;
      assert.equal(target.allowedUrl, expectedFileUrl);

      const harness = createFakeWebContents();
      installWindowNavigationGuards(harness.webContents, target.allowedUrl);

      assert.equal(harness.emitNavigation("will-navigate", expectedFileUrl), false);
      assert.equal(harness.emitNavigation("will-navigate", `${expectedFileUrl}#settings`), false);
      assert.equal(harness.emitNavigation("will-redirect", `${expectedFileUrl}?smoke=1`), false);

      for (const blocked of [
        pathToFileURL(join(root, "Downloads", "dropped.html")).href,
        "file:///tmp/renderer/index.html",
        pathToFileURL(join(realOut, "other.html")).href,
        `${expectedFileUrl}/../other.html`,
        `${expectedFileUrl}%2f..%2fother.html`,
        `${expectedFileUrl}%00.html`,
        `file://attacker.local${new URL(expectedFileUrl).pathname}`,
        `blob:${expectedFileUrl}`,
        "http://localhost:5173/",
        "https://example.com/",
        "data:text/html,<h1>drop</h1>",
        "about:blank",
      ]) {
        assert.equal(harness.emitNavigation("will-navigate", blocked), true, `will-navigate should block ${blocked}`);
        assert.equal(harness.emitNavigation("will-redirect", blocked), true, `will-redirect should block ${blocked}`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ignores ELECTRON_RENDERER_URL outside electron-vite dev mode and rejects non-loopback or unsafe dev URLs", () => {
    assert.equal(
      isDevRendererServerAllowed({
        isViteDevBuild: true,
        isPackaged: false,
        env: { NODE_ENV_ELECTRON_VITE: "development" },
      }),
      true,
    );
    assert.equal(
      isDevRendererServerAllowed({
        isViteDevBuild: false,
        isPackaged: false,
        env: { NODE_ENV_ELECTRON_VITE: "development" },
      }),
      false,
    );
    assert.equal(
      isDevRendererServerAllowed({
        isViteDevBuild: true,
        isPackaged: true,
        env: { NODE_ENV_ELECTRON_VITE: "development" },
      }),
      false,
    );
    assert.equal(
      isDevRendererServerAllowed({
        isViteDevBuild: true,
        isPackaged: false,
        env: {},
      }),
      false,
    );

    const dailyTarget = resolveAllowedRendererTarget({
      allowDevServerUrl: false,
      envRendererUrl: "http://localhost:5173/",
      rendererHtmlPath: "/app/out/renderer/index.html",
    });
    assert.equal(dailyTarget.kind, "file");
    assert.equal(dailyTarget.allowedUrl, "file:///app/out/renderer/index.html");

    for (const validLoopback of [
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      "http://[::1]:5173",
    ]) {
      assert.equal(
        resolveAllowedRendererTarget({
          allowDevServerUrl: true,
          envRendererUrl: validLoopback,
          rendererHtmlPath: "/app/out/renderer/index.html",
        }).kind,
        "url",
        validLoopback,
      );
    }

    for (const invalid of [
      "https://evil.example/app",
      "http://192.168.1.10:5173",
      "file:///tmp/index.html",
      "javascript:alert(1)",
      "data:text/html,hi",
      "http://user:pass@localhost:5173",
      "://broken",
    ]) {
      assert.throws(
        () => resolveAllowedRendererTarget({
          allowDevServerUrl: true,
          envRendererUrl: invalid,
          rendererHtmlPath: "/app/out/renderer/index.html",
        }),
        /ELECTRON_RENDERER_URL/,
        invalid,
      );
    }
    assert.equal(isAllowedRendererUrl("file:///tmp/", "file:///tmp/"), false);
  });

  it("rejects untrusted senderFrame calls across both hand-written and forwarded IPC channels without invoking handlers", async () => {
    const allowedUrl = "file:///Applications/Serika.app/Contents/Resources/app/out/renderer/index.html";
    const mainWebContents = { id: "main-web-contents" };
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const rawIpc = {
      handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) {
        handlers.set(channel, listener);
      },
    };
    const trustedIpc = createTrustedIpcMain(rawIpc as never, {
      allowedRendererUrl: allowedUrl,
      expectedSender: mainWebContents,
    });

    const sideEffects: string[] = [];
    trustedIpc.handle(IPC.backupData, () => {
      sideEffects.push("backupData");
      return "backed-up";
    });
    trustedIpc.handle(IPC.steer, (_event, input: unknown) => {
      sideEffects.push(`steer:${JSON.stringify(input)}`);
      return { ok: true };
    });

    const host = new Proxy({} as Record<string, unknown>, {
      get: (_target, prop) => prop === "current"
        ? new Proxy({}, {
          get: (_currentTarget, method) => (...args: unknown[]) => {
            sideEffects.push(`current.${String(method)}:${JSON.stringify(args)}`);
            return "forwarded-current";
          },
        })
        : (...args: unknown[]) => {
          sideEffects.push(`host.${String(prop)}:${JSON.stringify(args)}`);
          return "forwarded-host";
        },
    }) as unknown as RuntimeOwnership;
    registerForwardedIpc(trustedIpc, host);

    const validEvent: IpcSenderEventLike = {
      sender: mainWebContents,
      senderFrame: topFrame(allowedUrl),
    };
    assert.equal(await handlers.get(IPC.backupData)!(validEvent), "backed-up");
    assert.equal(await handlers.get(forwardChannel("current", "run"))!(validEvent, "hello", {}), "forwarded-current");
    const firstHostMethod = Object.keys(IPC_FORWARDS.host)[0]!;
    assert.equal(await handlers.get(forwardChannel("host", firstHostMethod as never))!(validEvent), "forwarded-host");
    assert.equal(sideEffects.length, 3);
    sideEffects.length = 0;

    const parentFrame = topFrame(allowedUrl);
    const childFrame = topFrame(allowedUrl, { parent: parentFrame, top: parentFrame });
    const throwingUrlFrame = {
      detached: false,
      parent: null,
      get url(): string {
        throw new Error("corrupt frame getter");
      },
    };

    const untrustedEvents: Array<{ name: string; event: unknown; pattern: RegExp }> = [
      { name: "null event", event: null, pattern: /缺少事件上下文/ },
      { name: "foreign webContents sender", event: { sender: { id: "other" }, senderFrame: topFrame(allowedUrl) }, pattern: /非主窗口来源/ },
      { name: "missing senderFrame", event: { sender: mainWebContents, senderFrame: null }, pattern: /缺少 senderFrame/ },
      { name: "detached senderFrame", event: { sender: mainWebContents, senderFrame: topFrame(allowedUrl, { detached: true }) }, pattern: /已脱离文档/ },
      { name: "child iframe with allowed URL", event: { sender: mainWebContents, senderFrame: childFrame }, pattern: /不允许子 frame/ },
      { name: "undefined parent field", event: { sender: mainWebContents, senderFrame: { url: allowedUrl, parent: undefined } }, pattern: /不允许子 frame/ },
      { name: "mismatched top reference", event: { sender: mainWebContents, senderFrame: topFrame(allowedUrl, { top: parentFrame }) }, pattern: /不允许子 frame/ },
      { name: "external https frame", event: { sender: mainWebContents, senderFrame: topFrame("https://evil.example/") }, pattern: /非法 renderer 来源/ },
      { name: "dropped local HTML with matching suffix", event: { sender: mainWebContents, senderFrame: topFrame("file:///tmp/out/renderer/index.html") }, pattern: /非法 renderer 来源/ },
      { name: "about:blank frame", event: { sender: mainWebContents, senderFrame: topFrame("about:blank") }, pattern: /非法 renderer 来源/ },
      { name: "data URL frame", event: { sender: mainWebContents, senderFrame: topFrame("data:text/html,evil") }, pattern: /非法 renderer 来源/ },
      { name: "blob URL frame", event: { sender: mainWebContents, senderFrame: topFrame(`blob:${allowedUrl}`) }, pattern: /非法 renderer 来源/ },
      { name: "throwing senderFrame.url", event: { sender: mainWebContents, senderFrame: throwingUrlFrame }, pattern: /corrupt frame getter/ },
    ];

    const channelsToCheck = [
      IPC.backupData,
      IPC.steer,
      forwardChannel("current", "run"),
      forwardChannel("current", "snapshot"),
      forwardChannel("host", firstHostMethod as never),
    ];

    for (const channel of channelsToCheck) {
      const handler = handlers.get(channel);
      assert.ok(handler, `missing handler for ${channel}`);
      for (const bad of untrustedEvents) {
        await assert.rejects(
          async () => handler(bad.event, "payload"),
          bad.pattern,
          `${channel} must reject ${bad.name}`,
        );
      }
    }
    assert.deepEqual(sideEffects, [], "rejected IPC calls must never execute any underlying handler");
  });

  it("exposes the preload bridge only in the top frame of the exact authorized renderer URL", () => {
    const prodUrl = "file:///Applications/Serika.app/Contents/Resources/app/out/renderer/index.html";
    const devUrl = "http://localhost:5173/";
    let exposed = 0;

    assert.equal(
      exposeInAuthorizedRenderer({
        currentUrl: `${prodUrl}#home`,
        argv: ["electron", rendererUrlArgument(prodUrl)],
        isTopFrame: true,
        expose: () => { exposed += 1; },
      }),
      true,
    );
    assert.equal(
      exposeInAuthorizedRenderer({
        currentUrl: "http://localhost:5173/index.html",
        argv: ["electron", rendererUrlArgument(devUrl)],
        isTopFrame: true,
        expose: () => { exposed += 1; },
      }),
      true,
    );
    assert.equal(exposed, 2);

    let untrustedExposures = 0;
    const deniedCases = [
      { currentUrl: prodUrl, argv: ["electron", rendererUrlArgument(prodUrl)], isTopFrame: false },
      { currentUrl: prodUrl, argv: ["electron"], isTopFrame: true },
      { currentUrl: prodUrl, argv: ["electron", rendererUrlArgument(prodUrl), rendererUrlArgument("https://evil.example/")], isTopFrame: true },
      { currentUrl: "file:///Users/victim/Downloads/index.html", argv: ["electron", rendererUrlArgument(prodUrl)], isTopFrame: true },
      { currentUrl: "https://evil.example/", argv: ["electron", rendererUrlArgument(devUrl)], isTopFrame: true },
      { currentUrl: "http://localhost:5174/", argv: ["electron", rendererUrlArgument(devUrl)], isTopFrame: true },
      { currentUrl: "about:blank", argv: ["electron", rendererUrlArgument(devUrl)], isTopFrame: true },
    ];
    for (const testCase of deniedCases) {
      assert.equal(
        exposeInAuthorizedRenderer({
          ...testCase,
          expose: () => { untrustedExposures += 1; },
        }),
        false,
      );
    }
    assert.equal(untrustedExposures, 0);
  });
});

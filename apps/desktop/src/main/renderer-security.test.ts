import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { exposeInAuthorizedRenderer, isAllowedRendererUrl, rendererUrlArgument } from "../shared/renderer-origin.js";
import { IPC, IPC_FORWARDS, forwardChannel } from "../shared/ui-contract.js";
import {
  createTrustedIpcMain, installWindowNavigationGuards, isDevRendererServerAllowed,
  registerForwardedIpc, resolveAllowedRendererTarget,
  type IpcSenderEventLike, type NavigationEventLike, type NavigationGuardWebContents, type SenderFrameLike,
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
      assert.ok(handler);
      handler({ preventDefault: () => { prevented = true; } });
      return prevented;
    },
    emitNavigation(kind: "will-navigate" | "will-redirect", url: string, legacyOnly = false): boolean {
      let prevented = false;
      const handler = listeners.get(kind);
      assert.ok(handler);
      const event: NavigationEventLike = legacyOnly
        ? { preventDefault: () => { prevented = true; } }
        : { url, preventDefault: () => { prevented = true; } };
      handler(event, url);
      return prevented;
    },
  };
}

function topFrame(url: string, overrides: Partial<SenderFrameLike> = {}): SenderFrameLike {
  const frame: SenderFrameLike = { url, detached: false, parent: null, ...overrides };
  if (!("top" in overrides)) (frame as { top?: unknown }).top = frame;
  return frame;
}

describe("renderer navigation, preload exposure, and IPC senderFrame guards", () => {
  it("enforces dev-server origin allowlist, canonicalizes production file:// targets, and blocks unsafe navigations", async () => {
    const devTarget = resolveAllowedRendererTarget({
      allowDevServerUrl: true,
      envRendererUrl: "http://localhost:5173",
      rendererHtmlPath: "/unused/out/renderer/index.html",
    });
    assert.equal(devTarget.kind, "url");
    const devHarness = createFakeWebContents();
    installWindowNavigationGuards(devHarness.webContents, devTarget.allowedUrl);
    assert.equal(devHarness.emitAttachWebview(), true);
    for (const allowed of ["http://localhost:5173/", "http://localhost:5173/index.html?view=chat#composer"]) {
      assert.equal(devHarness.emitNavigation("will-navigate", allowed), false);
      assert.equal(devHarness.emitNavigation("will-redirect", allowed, true), false);
    }
    for (const blocked of [
      "https://evil.example/phish", "http://localhost:5174/", "http://127.0.0.1:5173/", "https://localhost:5173/",
      "http://user:secret@localhost:5173/", "blob:http://localhost:5173/550e8400-e29b-41d4-a716-446655440000",
      "file:///Users/victim/Downloads/dropped.html", "file:///unused/out/renderer/index.html",
      "data:text/html,<script>window.runloom</script>", "about:blank", "javascript:alert(1)", "", "not a valid url",
    ]) {
      assert.equal(devHarness.emitNavigation("will-navigate", blocked), true);
      assert.equal(devHarness.emitNavigation("will-redirect", blocked), true);
      assert.equal(devHarness.emitNavigation("will-navigate", blocked, true), true);
    }

    const root = await mkdtemp(join(tmpdir(), "serika-renderer-guard-"));
    try {
      const realOut = join(root, "real-out", "renderer");
      await mkdir(realOut, { recursive: true });
      const htmlPath = join(realOut, "index.html");
      await writeFile(htmlPath, "<!doctype html><title>Serika</title>");
      await symlink(join(root, "real-out"), join(root, "linked-out"), "dir");
      const prodTarget = resolveAllowedRendererTarget({
        allowDevServerUrl: false,
        envRendererUrl: "https://evil.example/hijack",
        rendererHtmlPath: join(root, "linked-out", "renderer", "index.html"),
      });
      const expectedFileUrl = pathToFileURL(await realpath(htmlPath)).href;
      assert.equal(prodTarget.kind, "file");
      assert.equal(prodTarget.allowedUrl, expectedFileUrl);
      const prodHarness = createFakeWebContents();
      installWindowNavigationGuards(prodHarness.webContents, prodTarget.allowedUrl);
      assert.equal(prodHarness.emitNavigation("will-navigate", `${expectedFileUrl}#settings`), false);
      assert.equal(prodHarness.emitNavigation("will-redirect", `${expectedFileUrl}?smoke=1`), false);
      for (const blocked of [
        pathToFileURL(join(root, "Downloads", "dropped.html")).href, pathToFileURL(join(realOut, "other.html")).href,
        `${expectedFileUrl}/../other.html`, `${expectedFileUrl}%2f..%2fother.html`, `${expectedFileUrl}%00.html`,
        `file://attacker.local${new URL(expectedFileUrl).pathname}`, `blob:${expectedFileUrl}`,
        "http://localhost:5173/", "https://example.com/", "data:text/html,<h1>drop</h1>", "about:blank",
      ]) {
        assert.equal(prodHarness.emitNavigation("will-navigate", blocked), true);
        assert.equal(prodHarness.emitNavigation("will-redirect", blocked), true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    assert.equal(isDevRendererServerAllowed({ isViteDevBuild: true, isPackaged: false, env: { NODE_ENV_ELECTRON_VITE: "development" } }), true);
    assert.equal(isDevRendererServerAllowed({ isViteDevBuild: false, isPackaged: false, env: { NODE_ENV_ELECTRON_VITE: "development" } }), false);
    assert.equal(isDevRendererServerAllowed({ isViteDevBuild: true, isPackaged: true, env: { NODE_ENV_ELECTRON_VITE: "development" } }), false);
    assert.equal(isDevRendererServerAllowed({ isViteDevBuild: true, isPackaged: false, env: {} }), false);
    for (const loopback of ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173"]) {
      assert.equal(resolveAllowedRendererTarget({ allowDevServerUrl: true, envRendererUrl: loopback, rendererHtmlPath: "/app/index.html" }).kind, "url");
    }
    for (const invalid of ["https://evil.example/app", "http://192.168.1.10:5173", "file:///tmp/index.html", "javascript:alert(1)", "http://u:p@localhost:5173", "://broken"]) {
      assert.throws(() => resolveAllowedRendererTarget({ allowDevServerUrl: true, envRendererUrl: invalid, rendererHtmlPath: "/app/index.html" }), /ELECTRON_RENDERER_URL/);
    }
    assert.equal(isAllowedRendererUrl("file:///tmp/", "file:///tmp/"), false);
  });

  it("rejects untrusted senderFrames across all IPC channels and exposes preload only in the authorized top frame", async () => {
    const allowedUrl = "file:///Applications/Serika.app/Contents/Resources/app/out/renderer/index.html";
    const mainWebContents = { id: "main-web-contents" };
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const trustedIpc = createTrustedIpcMain(
      { handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => { handlers.set(ch, fn); } } as never,
      { allowedRendererUrl: allowedUrl, expectedSender: mainWebContents },
    );
    const sideEffects: string[] = [];
    trustedIpc.handle(IPC.backupData, () => { sideEffects.push("backup"); return "backed-up"; });
    trustedIpc.handle(IPC.steer, () => { sideEffects.push("steer"); return { ok: true }; });
    const host = new Proxy({} as Record<string, unknown>, {
      get: (_t, prop) => prop === "current"
        ? new Proxy({}, { get: (_c, m) => () => { sideEffects.push(`current.${String(m)}`); return "forwarded-current"; } })
        : () => { sideEffects.push(`host.${String(prop)}`); return "forwarded-host"; },
    }) as unknown as RuntimeOwnership;
    registerForwardedIpc(trustedIpc, host);

    const validEvent: IpcSenderEventLike = { sender: mainWebContents, senderFrame: topFrame(allowedUrl) };
    const firstHostMethod = Object.keys(IPC_FORWARDS.host)[0]!;
    assert.equal(await handlers.get(IPC.backupData)!(validEvent), "backed-up");
    assert.equal(await handlers.get(forwardChannel("current", "run"))!(validEvent, "hi", {}), "forwarded-current");
    assert.equal(await handlers.get(forwardChannel("host", firstHostMethod as never))!(validEvent), "forwarded-host");
    sideEffects.length = 0;

    const parentFrame = topFrame(allowedUrl);
    const throwingFrame = { detached: false, parent: null, get url(): string { throw new Error("corrupt frame getter"); } };
    const untrusted: Array<{ event: unknown; pattern: RegExp }> = [
      { event: null, pattern: /缺少事件上下文/ },
      { event: { sender: { id: "other" }, senderFrame: topFrame(allowedUrl) }, pattern: /非主窗口来源/ },
      { event: { sender: mainWebContents, senderFrame: null }, pattern: /缺少 senderFrame/ },
      { event: { sender: mainWebContents, senderFrame: topFrame(allowedUrl, { detached: true }) }, pattern: /已脱离文档/ },
      { event: { sender: mainWebContents, senderFrame: topFrame(allowedUrl, { parent: parentFrame, top: parentFrame }) }, pattern: /不允许子 frame/ },
      { event: { sender: mainWebContents, senderFrame: { url: allowedUrl, parent: undefined } }, pattern: /不允许子 frame/ },
      { event: { sender: mainWebContents, senderFrame: topFrame(allowedUrl, { top: parentFrame }) }, pattern: /不允许子 frame/ },
      { event: { sender: mainWebContents, senderFrame: topFrame("https://evil.example/") }, pattern: /非法 renderer 来源/ },
      { event: { sender: mainWebContents, senderFrame: topFrame("file:///tmp/out/renderer/index.html") }, pattern: /非法 renderer 来源/ },
      { event: { sender: mainWebContents, senderFrame: topFrame("about:blank") }, pattern: /非法 renderer 来源/ },
      { event: { sender: mainWebContents, senderFrame: topFrame("data:text/html,evil") }, pattern: /非法 renderer 来源/ },
      { event: { sender: mainWebContents, senderFrame: topFrame(`blob:${allowedUrl}`) }, pattern: /非法 renderer 来源/ },
      { event: { sender: mainWebContents, senderFrame: throwingFrame }, pattern: /corrupt frame getter/ },
    ];
    for (const ch of [IPC.backupData, IPC.steer, forwardChannel("current", "run"), forwardChannel("host", firstHostMethod as never)]) {
      for (const bad of untrusted) await assert.rejects(async () => handlers.get(ch)!(bad.event, "x"), bad.pattern);
    }
    assert.deepEqual(sideEffects, []);

    let exposed = 0;
    const devUrl = "http://localhost:5173/";
    assert.equal(exposeInAuthorizedRenderer({ currentUrl: `${allowedUrl}#home`, argv: ["e", rendererUrlArgument(allowedUrl)], isTopFrame: true, expose: () => { exposed += 1; } }), true);
    assert.equal(exposeInAuthorizedRenderer({ currentUrl: "http://localhost:5173/index.html", argv: ["e", rendererUrlArgument(devUrl)], isTopFrame: true, expose: () => { exposed += 1; } }), true);
    assert.equal(exposed, 2);
    let untrustedExposures = 0;
    for (const denied of [
      { currentUrl: allowedUrl, argv: ["e", rendererUrlArgument(allowedUrl)], isTopFrame: false },
      { currentUrl: allowedUrl, argv: ["e"], isTopFrame: true },
      { currentUrl: allowedUrl, argv: ["e", rendererUrlArgument(allowedUrl), rendererUrlArgument("https://evil.example/")], isTopFrame: true },
      { currentUrl: "file:///Users/victim/Downloads/index.html", argv: ["e", rendererUrlArgument(allowedUrl)], isTopFrame: true },
      { currentUrl: "https://evil.example/", argv: ["e", rendererUrlArgument(devUrl)], isTopFrame: true },
      { currentUrl: "http://localhost:5174/", argv: ["e", rendererUrlArgument(devUrl)], isTopFrame: true },
      { currentUrl: "about:blank", argv: ["e", rendererUrlArgument(devUrl)], isTopFrame: true },
    ]) {
      assert.equal(exposeInAuthorizedRenderer({ ...denied, expose: () => { untrustedExposures += 1; } }), false);
    }
    assert.equal(untrustedExposures, 0);
  });
});

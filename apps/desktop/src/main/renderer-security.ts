import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { isAllowedRendererUrl } from "../shared/renderer-origin.js";
import { IPC_FORWARDS, forwardChannel } from "../shared/ui-contract.js";
import type { RuntimeOwnership } from "./runtime-ownership.js";

export type AllowedRendererTarget =
  | { readonly kind: "url"; readonly url: string; readonly allowedUrl: string }
  | { readonly kind: "file"; readonly filePath: string; readonly allowedUrl: string };

export interface NavigationEventLike { readonly url?: string; preventDefault(): void }
export interface NavigationGuardWebContents {
  on(event: "will-attach-webview", listener: (event: { preventDefault(): void }) => void): unknown;
  on(event: "will-navigate", listener: (event: NavigationEventLike, url: string) => void): unknown;
  on(event: "will-redirect", listener: (event: NavigationEventLike, url: string) => void): unknown;
}
export interface SenderFrameLike { readonly url: string; readonly detached?: boolean; readonly parent: unknown; readonly top?: unknown }
export interface IpcSenderEventLike { readonly sender?: unknown; readonly senderFrame: SenderFrameLike | null | undefined }
export interface TrustedIpcOptions { readonly allowedRendererUrl: string; readonly expectedSender?: unknown }

const isLoopback = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";

export function isDevRendererServerAllowed(options: { isViteDevBuild: boolean; isPackaged: boolean; env: NodeJS.ProcessEnv }): boolean {
  return options.isViteDevBuild && !options.isPackaged && options.env["NODE_ENV_ELECTRON_VITE"] === "development";
}

export function resolveAllowedRendererTarget(options: {
  allowDevServerUrl: boolean; envRendererUrl: string | undefined; rendererHtmlPath: string;
}): AllowedRendererTarget {
  const configured = options.allowDevServerUrl ? options.envRendererUrl?.trim() : undefined;
  if (configured) {
    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new Error("ELECTRON_RENDERER_URL 不是合法的 URL");
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host || !isLoopback(parsed.hostname) || parsed.username || parsed.password) {
      throw new Error("ELECTRON_RENDERER_URL 仅支持本机回环的无凭据 http(s) 地址");
    }
    return { kind: "url", url: configured, allowedUrl: parsed.href };
  }
  const absolutePath = resolve(options.rendererHtmlPath);
  let canonicalPath = absolutePath;
  try {
    canonicalPath = realpathSync(absolutePath);
  } catch { /* unit fixtures without an emitted bundle */ }
  return { kind: "file", filePath: canonicalPath, allowedUrl: pathToFileURL(canonicalPath).href };
}

export function installWindowNavigationGuards(webContents: NavigationGuardWebContents, allowedRendererUrl: string): void {
  webContents.on("will-attach-webview", (event) => event.preventDefault());
  const guard = (event: NavigationEventLike, legacyUrl: string): void => {
    const targetUrl = typeof event.url === "string" ? event.url : legacyUrl;
    if (!isAllowedRendererUrl(targetUrl, allowedRendererUrl)) event.preventDefault();
  };
  webContents.on("will-navigate", guard);
  webContents.on("will-redirect", guard);
}

export function assertTrustedIpcSender(event: IpcSenderEventLike, options: TrustedIpcOptions): void {
  if (!event || typeof event !== "object") throw new Error("拒绝未授权的 IPC 调用：缺少事件上下文");
  if (options.expectedSender !== undefined && event.sender !== options.expectedSender) throw new Error("拒绝未授权的 IPC 调用：非主窗口来源");
  const frame = event.senderFrame;
  if (!frame || typeof frame !== "object") throw new Error("拒绝未授权的 IPC 调用：缺少 senderFrame");
  if (frame.detached === true) throw new Error("拒绝未授权的 IPC 调用：senderFrame 已脱离文档");
  if (frame.parent !== null || (frame.top !== undefined && frame.top !== frame)) throw new Error("拒绝未授权的 IPC 调用：不允许子 frame 调用");
  if (!isAllowedRendererUrl(frame.url, options.allowedRendererUrl)) throw new Error("拒绝未授权的 IPC 调用：非法 renderer 来源");
}

export function createTrustedIpcMain(rawIpcMain: Pick<IpcMain, "handle">, options: TrustedIpcOptions): Pick<IpcMain, "handle"> {
  return {
    handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => any): void {
      rawIpcMain.handle(channel, (event, ...args) => {
        assertTrustedIpcSender(event, options);
        return listener(event, ...args);
      });
    },
  };
}

type Callable = Record<string, (...args: unknown[]) => unknown>;
const currentMethods: readonly (keyof RuntimeOwnership["current"])[] = Object.keys(IPC_FORWARDS.current) as (keyof typeof IPC_FORWARDS.current)[];
const hostMethods: readonly (keyof RuntimeOwnership)[] = Object.keys(IPC_FORWARDS.host) as (keyof typeof IPC_FORWARDS.host)[];

export function registerForwardedIpc(ipc: Pick<IpcMain, "handle">, host: RuntimeOwnership): void {
  for (const method of currentMethods) {
    const arity: number = IPC_FORWARDS.current[method as keyof typeof IPC_FORWARDS.current];
    ipc.handle(forwardChannel("current", method), (_event, ...args: unknown[]) =>
      method === "snapshot" ? host.snapshot() : (host.current as unknown as Callable)[method]!(...args.slice(0, arity)));
  }
  for (const method of hostMethods) {
    const arity: number = IPC_FORWARDS.host[method as keyof typeof IPC_FORWARDS.host];
    ipc.handle(forwardChannel("host", method), (_event, ...args: unknown[]) =>
      (host as unknown as Callable)[method]!(...args.slice(0, arity)));
  }
}

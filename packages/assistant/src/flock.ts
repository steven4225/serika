import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { abortReason, throwIfAborted } from "./workspace-path.js";

const HOLDER_SCRIPT = "process.stdin.resume(); process.stdout.write('runloom-flock-ready\\n'); process.stdin.on('end', () => process.exit(0)); process.stdin.on('error', () => process.exit(0));";
const neverAborted = new AbortController().signal;

export interface FlockHandle {
  release(): Promise<void>;
}

export class FlockError extends Error {
  constructor(readonly code: "BUSY" | "UNAVAILABLE", message: string) {
    super(message);
    this.name = "FlockError";
  }
}

const killQuietly = (child: ChildProcessWithoutNullStreams) => {
  try { child.kill("SIGTERM"); } catch { /* Process may already have exited. */ }
};

export async function acquireFlock(path: string, signal: AbortSignal = neverAborted): Promise<FlockHandle> {
  return acquire(path, signal, false);
}

export async function tryAcquireFlock(path: string, signal: AbortSignal = neverAborted): Promise<FlockHandle | null> {
  try { return await acquire(path, signal, true); }
  catch (error) {
    if (error instanceof FlockError && error.code === "BUSY") return null;
    throw error;
  }
}

async function acquire(path: string, signal: AbortSignal, nonBlocking: boolean): Promise<FlockHandle> {
  throwIfAborted(signal);
  await mkdir(dirname(path), { recursive: true });
  const handle = await open(path, "a");
  await handle.close();

  const file = process.platform === "darwin" ? "/usr/bin/lockf" : "/usr/bin/flock";
  const args = process.platform === "darwin" ? [...(nonBlocking ? ["-t", "0"] : []), "-k"] : (nonBlocking ? ["-n"] : []);
  const child = spawn(file, [...args, path, process.execPath, "-e", HOLDER_SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    ...(process.versions.electron ? { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } } : {}),
  });
  child.stdin.on("error", () => undefined);
  child.stdout.setEncoding("utf8");
  child.stderr.resume();

  let ready = false;
  let settled = false;
  let output = "";
  let abortListener: (() => void) | undefined;
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const readyPromise = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
  let resolveClosed!: () => void;
  const closed = new Promise<void>(res => { resolveClosed = res; });
  const failBeforeReady = (error: unknown) => { if (!settled) { settled = true; rejectReady(error); } };

  child.stdout.on("data", (chunk: string) => {
    if (ready || settled) return;
    output += chunk;
    if (output.includes("runloom-flock-ready\n")) { ready = true; settled = true; resolveReady(); }
  });
  child.once("error", error => {
    if (!ready) failBeforeReady(new FlockError("UNAVAILABLE", `Unable to start flock helper: ${String(error)}`));
  });
  child.once("close", (code, signalName) => {
    resolveClosed();
    if (ready) return;
    if (nonBlocking && signalName === null && code !== null && code !== 0) {
      failBeforeReady(new FlockError("BUSY", "Lock is already held"));
    } else {
      failBeforeReady(new FlockError("UNAVAILABLE", signalName === null ? `flock helper exited with code ${String(code)}` : `flock helper terminated by ${signalName}`));
    }
  });

  const abortPromise = new Promise<never>((_, reject) => {
    abortListener = () => { killQuietly(child); reject(abortReason(signal)); };
    if (signal.aborted) abortListener();
    else signal.addEventListener("abort", abortListener, { once: true });
  });

  try {
    await Promise.race([readyPromise, abortPromise]);
    throwIfAborted(signal);
  } catch (error) {
    killQuietly(child);
    await closed;
    throw error;
  } finally {
    if (abortListener) signal.removeEventListener("abort", abortListener);
  }

  let released = false;
  return {
    async release(): Promise<void> {
      if (released || !ready) return;
      released = true;
      try { child.stdin.write("x"); child.stdin.end(); } catch { killQuietly(child); }
      await closed;
    },
  };
}

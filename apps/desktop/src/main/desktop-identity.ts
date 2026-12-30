import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { createThreadTranscriptReader, excludedTranscriptView, transcriptExclusions } from "@serika/core";
import type { ThreadSummary } from "../shared/ui-contract.js";

export interface DesktopIdentityPreference {
  version: 1; configPath: string; workspaceRoot: string | null; transcriptDirectory: string; threadId: string;
}
export interface DesktopIdentityResolution extends DesktopIdentityPreference { identitySource: "saved" | "explicit" }
export interface DesktopThread { threadId: string; transcriptDirectory: string }
interface DesktopProfile { configPath: string; workspaceRoot: string | null; activeThreadId: string; threads: DesktopThread[] }
interface IdentityRegistry { version: 2; profiles: DesktopProfile[] }
type IdentityOptions = { applicationHome: string; configPath: string; workspaceRoot: string | null; cwd: string };

function isIdentity(value: unknown): value is DesktopIdentityPreference {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return item.version === 1 && typeof item.configPath === "string" && isAbsolute(item.configPath) &&
    (item.workspaceRoot === null || (typeof item.workspaceRoot === "string" && isAbsolute(item.workspaceRoot))) &&
    typeof item.transcriptDirectory === "string" && isAbsolute(item.transcriptDirectory) &&
    typeof item.threadId === "string" && item.threadId.trim().length > 0;
}

async function readRegistry(applicationHome: string): Promise<IdentityRegistry> {
  const path = join(applicationHome, "desktop", "desktop-identity.json");
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (isIdentity(parsed)) {
      return {
        version: 2,
        profiles: [{
          configPath: parsed.configPath, workspaceRoot: parsed.workspaceRoot, activeThreadId: parsed.threadId,
          threads: [{ threadId: parsed.threadId, transcriptDirectory: parsed.transcriptDirectory }],
        }],
      };
    }
    const registry = parsed as IdentityRegistry;
    if (!registry || registry.version !== 2 || !Array.isArray(registry.profiles) || registry.profiles.length > 32 || registry.profiles.some((p) =>
      !Array.isArray(p.threads) || p.threads.length < 1 || p.threads.length > 100 || new Set(p.threads.map((t) => t.threadId)).size !== p.threads.length ||
      !p.threads.some((t) => t.threadId === p.activeThreadId) || p.threads.some((t) => !isIdentity({ version: 1, ...p, ...t })))) {
      throw new Error("Invalid identity registry");
    }
    if (new Set(registry.profiles.map((p) => JSON.stringify([p.configPath]))).size !== registry.profiles.length) {
      throw new Error("Duplicate identity profiles");
    }
    return registry;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 2, profiles: [] };
    throw new Error(`Cannot read desktop identity ${path}; refusing to reset conversation identity`, { cause: error });
  }
}

async function writeRegistry(applicationHome: string, registry: IdentityRegistry): Promise<void> {
  if (registry.profiles.length > 32 || registry.profiles.some((p) => p.threads.length > 100)) {
    throw new Error("Conversation list is full");
  }
  const dir = join(applicationHome, "desktop");
  const identityPath = join(dir, "desktop-identity.json");
  const tmp = `${identityPath}.${randomUUID()}.tmp`;
  await mkdir(dir, { recursive: true });
  try {
    const file = await open(tmp, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(registry, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, identityPath);
    if (process.platform !== "win32") {
      const d = await open(dir, "r");
      try {
        await d.sync();
      } finally {
        await d.close();
      }
    }
  } finally {
    await unlink(tmp).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
  }
}

const findProfile = (registry: IdentityRegistry, options: IdentityOptions) =>
  registry.profiles.find((p) => p.configPath === resolve(options.cwd, options.configPath));

export async function listDesktopThreads(options: IdentityOptions): Promise<DesktopThread[]> {
  return findProfile(await readRegistry(options.applicationHome), options)?.threads ?? [];
}

export async function registerDesktopThread(options: IdentityOptions, thread: DesktopThread): Promise<void> {
  const configPath = resolve(options.cwd, options.configPath);
  if (!isIdentity({ version: 1, configPath, workspaceRoot: options.workspaceRoot, ...thread })) {
    throw new Error("Invalid conversation identity");
  }
  const registry = await readRegistry(options.applicationHome);
  let profile = findProfile(registry, options);
  if (!profile) {
    profile = { configPath, workspaceRoot: options.workspaceRoot, activeThreadId: thread.threadId, threads: [] };
    registry.profiles.push(profile);
  }
  const existing = profile.threads.find((item) => item.threadId === thread.threadId);
  if (existing && existing.transcriptDirectory !== thread.transcriptDirectory) {
    throw new Error("This Thread is already registered from a different directory");
  }
  if (!existing) profile.threads.push({ threadId: thread.threadId, transcriptDirectory: thread.transcriptDirectory });
  await writeRegistry(options.applicationHome, registry);
}

export async function selectDesktopThread(options: IdentityOptions, threadId: string): Promise<DesktopIdentityResolution> {
  const registry = await readRegistry(options.applicationHome);
  const profile = findProfile(registry, options);
  const thread = profile?.threads.find((item) => item.threadId === threadId);
  if (!profile || !thread) throw new Error("Conversation is not registered in this workspace");
  profile.activeThreadId = threadId;
  await writeRegistry(options.applicationHome, registry);
  return { version: 1, configPath: profile.configPath, workspaceRoot: options.workspaceRoot, ...thread, identitySource: "saved" };
}

export async function createDesktopThread(options: IdentityOptions): Promise<DesktopThread> {
  const threadId = randomUUID();
  const thread = { threadId, transcriptDirectory: join(options.applicationHome, "transcripts", threadId) };
  await registerDesktopThread(options, thread);
  return thread;
}

export async function resolveDesktopIdentity(options: IdentityOptions & { env: NodeJS.ProcessEnv }): Promise<DesktopIdentityResolution> {
  const configPath = resolve(options.cwd, options.configPath);
  const profile = findProfile(await readRegistry(options.applicationHome), options);
  const selected = profile?.threads.find((t) => t.threadId === profile.activeThreadId);
  const matching = profile && selected ? { version: 1 as const, configPath, workspaceRoot: options.workspaceRoot, ...selected } : undefined;
  const explicitThread = options.env.RUNLOOM_THREAD?.trim();
  const explicitDirectory = options.env.RUNLOOM_TRANSCRIPTS?.trim();
  if (explicitThread || explicitDirectory) {
    const key = createHash("sha256").update(JSON.stringify([configPath, explicitDirectory ?? null])).digest("hex").slice(0, 24);
    return {
      version: 1, configPath, workspaceRoot: options.workspaceRoot, identitySource: "explicit",
      threadId: explicitThread || matching?.threadId || `desktop-explicit-${key}`,
      transcriptDirectory: explicitDirectory ? resolve(options.cwd, explicitDirectory) : matching?.transcriptDirectory ?? join(options.applicationHome, "transcripts", `explicit-${key}`),
    };
  }
  if (matching) return { ...matching, identitySource: "saved" };
  const thread = await createDesktopThread(options);
  return selectDesktopThread(options, thread.threadId);
}

const readHistory = createThreadTranscriptReader();
type SummaryProjection = Pick<ThreadSummary, "title" | "messageCount" | "preview" | "matchesQuery" | "matchedMessageId" | "savedAt" | "error">;
const summaries = new Map<string, { stamp: string; value: SummaryProjection }>();
const fileStamp = (s: Awaited<ReturnType<typeof lstat>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
const compact = (text: string) => text.replace(/\s+/g, " ").trim();

export async function inspectThread(thread: DesktopThread, query = ""): Promise<ThreadSummary> {
  const path = join(thread.transcriptDirectory, `${createHash("sha256").update(thread.threadId).digest("hex")}.jsonl`);
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Transcript is not a regular file");
    const key = JSON.stringify([path, thread.threadId, query]);
    const cached = summaries.get(key);
    summaries.delete(key);
    if (cached?.stamp === fileStamp(stat)) {
      summaries.set(key, cached);
      return { ...thread, ...cached.value };
    }
    const transcript = await readHistory(path, thread.threadId, { companions: true });
    const messages = excludedTranscriptView(transcript.messages, transcriptExclusions(transcript.companions, thread.threadId)) as Array<{
      id?: string; role: string; parts: Array<{ type: string; text?: string }>; metadata?: { source?: string };
    }>;
    if (messages.some((m) => !["user", "assistant", "system"].includes(m.role) || !Array.isArray(m.parts))) {
      throw new Error("Invalid committed messages");
    }
    let background = false;
    const conversation: Array<{ id?: string; role: string; text: string }> = [];
    for (const message of messages) {
      if (message.role === "user") background = message.metadata?.source === "auto-consolidation";
      if (background || message.role === "system") continue;
      const text = message.parts.flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join(" ");
      if (text.trim()) {
        conversation.push({
          ...(typeof message.id === "string" && message.id.trim().length > 0 ? { id: message.id } : {}),
          role: message.role,
          text,
        });
      }
    }
    const title = compact(conversation.find((m) => m.role === "user")?.text.split("\n").find((l) => l.trim()) ?? "").slice(0, 48) || "新对话";
    const matched = query ? [...conversation].reverse().find((m) => m.text.toLocaleLowerCase().includes(query.toLocaleLowerCase())) : undefined;
    const previewText = compact(matched?.text ?? conversation.at(-1)?.text ?? "");
    const matchIndex = query ? previewText.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()) : -1;
    const start = Math.max(0, matchIndex - 30);
    const preview = `${start ? "…" : ""}${previewText.slice(start, start + 160)}${previewText.length > start + 160 ? "…" : ""}`;
    const value: SummaryProjection = {
      title, messageCount: messages.length, preview, matchesQuery: !query || !!matched,
      ...(query && matched?.id ? { matchedMessageId: matched.id } : {}),
      savedAt: stat.mtime.toISOString(), ...(transcript.incompleteTail ? { error: "末尾有未完成记录；这里只展示最近完整快照" } : {}),
    };
    if (fileStamp(await lstat(path)) === fileStamp(stat)) {
      summaries.set(key, { stamp: fileStamp(stat), value });
      while (summaries.size > 200) summaries.delete(summaries.keys().next().value!);
    }
    return { ...thread, ...value };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...thread, title: "新对话", messageCount: 0 };
    return { ...thread, title: thread.threadId, messageCount: null, error: error instanceof Error ? error.message : "无法读取历史" };
  }
}

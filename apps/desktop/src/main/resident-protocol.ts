import type { AppInfo, MainToRenderer, UiSnapshot } from "../shared/ui-contract.js";
import type { DesktopRuntime } from "./desktop-runtime.js";
import type { RuntimeBridge } from "./runtime-bridge.js";

export const RESIDENT_VERSION = 3;
export const MAX_RESIDENT_FRAME_BYTES = 16 * 1024 * 1024;
export const MAX_RESIDENT_PENDING = 32;

// Deliberately excludes shutdown, threadActivity, and arbitrary property access.
export const RESIDENT_HOST_METHODS = ["pomodoro", "exportBackup", "listThreads", "createThread", "selectThread", "enableMemory", "setModuleEnabled", "setModelPreset", "setAuthorizedDirectories", "selectProject", "setAutonomyEnabled", "getComputerConnection", "findComputerDrivers", "checkComputerConnection", "saveComputerConnection", "listHerdrSessions", "listHerdrPanes", "setHerdrTarget", "getLifecycleStatus", "retryConnection", "telegramStatus", "setTelegramEnabled", "setTelegramAutonomyEnabled", "beginTelegramPairing", "confirmTelegramPairing", "reviewTelegramInput", "setTelegramTaskRoute", "retryTelegramDelivery", "resolveTelegramDelivery"] as const satisfies readonly (keyof DesktopRuntime)[];
export const RESIDENT_BRIDGE_METHODS = [
  "history", "historyPage", "home", "run", "steer", "cancel", "confirm", "selectHerdrTarget", "command", "listRuns", "getRun",
  "getContextDiagnostics", "getAutomationDiagnostics", "getAutomationOverview", "scheduleSkill", "changeAutomationSchedule",
  "getDreamingOverview", "dream", "changeLearnedSkill", "getLearnedSkillReferences", "runSkill",
  "listRecipes", "changeRecipe",
  "getMemoryLibrary", "readMemoryDocument", "changeMemoryLibrary",
  "listMemories", "getMemory", "updateMemory", "applyMemoryAction", "getMemoryMaintenance",
  "getMemoryReferences",
  "getRssSubscriptions", "updateRssSubscriptions", "getRssInbox", "acknowledgeRssResult", "getTaskInbox", "getScheduledTask", "acknowledgeTaskResult",
  "createWorkTask", "listWorkTasks", "getWorkTask", "getWorkTaskDeliveryDraft", "getWorkTaskContinuation", "getWorkTaskArtifact", "runWorkTask",
  "submitWorkTaskDelivery", "recordHumanAcceptance", "reconcileWorkTask", "cancelWorkTask", "requestWorkTaskChanges",
] as const satisfies readonly (keyof RuntimeBridge)[];

type AsyncMethod<T> = T extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
export type RemoteRuntimeBridge = { [K in typeof RESIDENT_BRIDGE_METHODS[number]]: AsyncMethod<RuntimeBridge[K]> } & { snapshot(): UiSnapshot };
export type RemoteRuntimeMethods = { [K in typeof RESIDENT_HOST_METHODS[number]]: AsyncMethod<DesktopRuntime[K]> };
export interface ResidentScope { applicationHome: string; configPath: string }
export interface ResidentState { revision: number; info: AppInfo; snapshot: UiSnapshot }
export type ResidentClientFrame =
  | { type: "hello"; version: number; token: string; scope: ResidentScope }
  | { type: "request"; id: string; target: "host" | "current" | "state"; method: string; args: unknown[] };
export type ResidentServerFrame =
  | { type: "response-chunk"; id: string; index: number; count: number; data: string }
  | { type: "ready"; state: ResidentState }
  | { type: "event"; message: MainToRenderer; state: ResidentState }
  | { type: "response"; id: string; ok: true; value: unknown; state: ResidentState }
  | { type: "response"; id: string; ok: false; error: string; state: ResidentState }
  | { type: "rejected"; error: string };

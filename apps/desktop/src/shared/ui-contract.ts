import type {
  AssistantController, AssistantRunOptions, AssistantSnapshot, AssistantSteerRecord, AssistantSteerResponse,
  AutomationDiagnostics, AutomationOverview, AutomationResult, AutomationScheduleAction, CapabilityStatus,
  ContextBudgetConfig, ContextDiagnostics, ContextResult, ExecutionRunRecord, ExecutionToolRecord, FormalMemory,
  HerdrPane, HerdrSession, HerdrTarget, HomeSnapshot, InspectedModelPreset, InspectedModelsView, MemoryAction,
  MemoryEditInput, MemoryFactReceipt, MemoryLibraryAction, MemoryLibraryDocument, MemoryLibraryView,
  MemoryListInput, MemoryMaintenance, MemoryPage, MemoryReferenceSnapshot, MemoryResult, ModelThinkingMode,
  ModelUsagePage, PendingHerdrSelection, PomodoroResult, Project, RecipeChange, RecipeEntry,
  ReminderConfirmationFields, RssAction, RssInbox, RssResult, RssView, ScheduleSkillInput, ScheduledSkillSaved,
  SelectHerdrTargetInput, SkillResult, SkillRunInput, TaskListV3, TaskRecordV4, resolveTuiModuleConfig,
} from "@serika/assistant";
import { contextBudgetStatus, contextBudgetThresholds, isSilentTaskCompletion } from "@serika/assistant/browser";
import type { AgentEvent, RunResult } from "@serika/core";
import type { UIMessage } from "ai";
import type { AppBuildInfo } from "./build-identity.js";
import type {
  WorkTask, WorkTaskArtifactInput, WorkTaskArtifactPreview, WorkTaskContinuation,
  WorkTaskDeliveryDraft, WorkTaskInputs, WorkTaskReadInput, WorkTaskReadResult, WorkTaskResult,
} from "./work-tasks.js";

export type {
  AssistantSteerRecord, ExecutionRunRecord, ExecutionToolRecord, HerdrPane, HerdrSession,
  InspectedModelPreset, InspectedModelsView, ModelThinkingMode, PendingHerdrSelection, SelectHerdrTargetInput,
} from "@serika/assistant";

export interface BackupResult { path: string; files: number; threads: number }
export interface RestoreResult extends BackupResult { transcriptDirectory: string; originWorkspace: string }
export interface RestorePreview {
  id: string; originWorkspace: string; createdAt: string; threads: number; files: number; stores: string[];
}
export interface ResidentServiceState {
  ok: boolean; registered: boolean; running: boolean; compatible: boolean; label: string; message?: string;
}
export type TelegramBindingRunState = "idle" | "running" | "awaiting_approval" | "awaiting_review";
export interface TelegramAccountStatus {
  accountId: string;
  tokenEnvKey: string;
  tokenConfigured: boolean;
  enabled: boolean;
  connection: "disabled" | "connecting" | "online" | "failed";
  botId: number | null;
  botUsername: string | null;
  hasTopicsEnabled: boolean;
  owner: { userId: number; chatId: number; name: string } | null;
  pairing: { code: string; expiresAt: string; proposed: { userId: number; chatId: number; name: string } | null } | null;
  lastError: string | null;
}
export interface TelegramBindingStatus {
  key: string;
  accountId: string;
  botId: number;
  botUsername: string | null;
  userId: number;
  chatId: number;
  ownerName: string;
  messageThreadId: number | null;
  topicTitle: string | null;
  threadId: string;
  threadTitle: string;
  runState: TelegramBindingRunState;
  autonomyEnabled: boolean;
  autonomyPaused: boolean;
  autonomyThreadBound: boolean;
  awaitingReviewCount: number;
  canUnbind: boolean;
}
export interface TelegramTopicUnbindInput {
  botId: number;
  chatId: number;
  messageThreadId: number;
}
export interface TelegramAutonomySettingInput {
  enabled: boolean;
  expectedEnabled: boolean;
  expectedOwner: { userId: number; chatId: number; threadId?: string };
  botId?: number;
  messageThreadId?: number | null;
}
export interface TelegramStatus {
  available: boolean; tokenConfigured: boolean; enabled: boolean; autonomyEnabled?: boolean; autonomyPaused?: boolean;
  autonomyThreadBound?: boolean;
  connection: "disabled" | "connecting" | "online" | "failed"; botUsername: string | null;
  owner: { userId: number; chatId: number; name: string; threadId: string } | null;
  activeThread?: { threadId: string; title: string } | null;
  pairing: { code: string; expiresAt: string; proposed: { userId: number; chatId: number; name: string } | null } | null;
  lastError: string | null; awaitingReview: number; failedDeliveries: number; unknownDeliveries: number;
  accounts?: TelegramAccountStatus[];
  bindings?: TelegramBindingStatus[];
  reviews: {
    key: string;
    runId: string | null;
    taskId: string | null;
    botId?: number;
    messageThreadId?: number | null;
    targetLabel?: string;
    threadId?: string;
    threadTitle?: string;
    preview?: string;
  }[];
  pendingDeliveries: number;
  capacity?: { inputs: number; inputLimit: number; deliveries: number; deliveryLimit: number; blocked: boolean };
  routes: {
    id: string;
    kind: "once" | "recurring";
    fromRunAt: string;
    botId?: number;
    messageThreadId?: number | null;
    targetLabel?: string;
  }[];
  deliveries: {
    key: string; state: "pending" | "sending" | "submitted" | "failed" | "unknown";
    preview: string; messageId: number | null; retryAllowed: boolean; error: string | null; reviewReport?: string;
    botId?: number;
    messageThreadId?: number | null;
    targetLabel?: string;
  }[];
}
export const telegramUnavailable = (): TelegramStatus => ({
  available: false, tokenConfigured: false, enabled: false, connection: "disabled", botUsername: null,
  owner: null, pairing: null, lastError: "请先启用并连接常驻助手，再接入 Telegram。", awaitingReview: 0,
  failedDeliveries: 0, unknownDeliveries: 0, reviews: [], pendingDeliveries: 0, routes: [], deliveries: [],
});

export type RunPhase = "primary" | "consolidation" | "skill";
export type UiState =
  | { kind: "idle" }
  | { kind: "running"; runId: string | null; phase: RunPhase; background?: true; source?: "telegram" }
  | { kind: "compacting" }
  | { kind: "command"; name: string };

export interface PendingApproval {
  approvalId: string; toolCallId: string; toolName: string; input: unknown; preview: string;
  herdr?: NonNullable<NonNullable<AssistantSnapshot["pendingApproval"]>["herdr"]>;
  remember?: { label: string }; reminder?: ReminderConfirmationFields;
}
export interface ShellProgressChunk {
  toolCallId: string; sequence: number; stream: "stdout" | "stderr"; text: string; truncated: boolean;
}
export interface ToolActivity {
  toolCallId: string; toolName: string; status: "completed" | "failed";
  outcomeUnknown?: boolean; errorCode?: string; summary: string; truncated: boolean;
}
export interface HerdrTargetInput {
  target: Pick<HerdrTarget, "session" | "paneId" | "terminalId"> | null; expected: HerdrTarget | null;
}
export interface ComputerConnectionView { enabled: boolean; executable: string; allowedBundleIds: string[]; revision: string }
export interface ComputerConnectionInput { enabled: boolean; executable: string; allowedBundleIds: string[]; expectedRevision: string }
export type ComputerConnectionCheck =
  { executable: string; permissions: "not_checked" } &
  ({ ok: true; apps: string[] } | { ok: false; error: { code: string; message: string } });
export type DirectoryAuthorization = Awaited<ReturnType<typeof resolveTuiModuleConfig>>["authorizedDirectories"][number];
export interface DirectorySettingsInput {
  directories: readonly DirectoryAuthorization[]; expectedDirectories: readonly DirectoryAuthorization[];
}
export interface ModelPresetSelectionInput { presetId: string; expectedPresetId: string | null }

export interface AppInfo {
  terminalTarget?: HerdrTarget; memoryLibrary?: true; attachments?: true; pomodoroControls?: true;
  autonomy?: { enabled: boolean; directory: string | null }; recoveryWorkspace?: { originalWorkspace: string };
  runtimeRecovery?: { state: "failed"; message: string }; build?: AppBuildInfo; entryMode?: "daily" | "test";
  modules?: { id: string; enabled: boolean }[]; capabilities?: CapabilityStatus;
  moduleOptions?: { webSearch: boolean; webFeed: boolean; autoConsolidate: boolean }; configPath?: string | null;
  modelAlias: string; modelId?: string; thinking?: ModelThinkingMode; models?: InspectedModelsView;
  computer: { enabled: boolean; allowedBundleIds: string[] }; identitySource?: "saved" | "explicit";
  threadId: string; temporaryThread: boolean; directory: string; temporaryDirectory: boolean;
  workspaceRoot: string | null; projectDirectory: string | null; project?: Project | null;
  authorizedDirectories: readonly DirectoryAuthorization[]; tuiMode: boolean; commands: string[];
  totalTimeoutMs: number; shellTimeoutMs: number;
  memory: { enabled: boolean; autoConsolidate: boolean }; workTasks: boolean;
}

export interface UiSnapshot {
  state: UiState; canSubmit: boolean; canSteer: boolean; steers: readonly AssistantSteerRecord[];
  pendingApproval: PendingApproval | null; pendingHerdrSelection?: PendingHerdrSelection | null;
  recentOutput: string; outputTruncated: boolean; toolActivity: readonly ToolActivity[];
  lastPrimaryResult: RunResult | null; resultTextTruncated: boolean; shellProgress: readonly ShellProgressChunk[];
}

export type MainToRenderer =
  | { type: "task-result-available" }
  | { type: "identity-changed"; info: AppInfo; reason?: "modules" | "context" | "directories" | "models"; configurationError?: string }
  | { type: "state"; state: UiState }
  | { type: "output"; text: string }
  | { type: "home"; snapshot: HomeSnapshot | null }
  | { type: "module-notification"; moduleId: string; message: string }
  | { type: "approval"; approval: PendingApproval }
  | { type: "approval-cleared"; approvalId: string }
  | { type: "approval-decision"; runId: string | null; input: ConfirmInput; approval: PendingApproval | null; accepted: boolean; source: "runtime-bridge"; decidedAt: string }
  | { type: "herdr-selection"; selection: PendingHerdrSelection }
  | { type: "herdr-selection-cleared"; selectionId: string }
  | { type: "herdr-selection-decision"; runId: string | null; input: SelectHerdrTargetInput; selection: PendingHerdrSelection | null; accepted: boolean; source: "runtime-bridge"; decidedAt: string }
  | { type: "steer"; steer: AssistantSteerRecord }
  | { type: "event"; phase: RunPhase; event: AgentEvent }
  | { type: "result"; phase: RunPhase; result: RunResult }
  | { type: "shell-progress"; phase: RunPhase; runId: string; progress: ShellProgressChunk }
  | { type: "memory-updated"; reason: "write" }
  | { type: "memory-references-changed" }
  | { type: "work-task-updated"; task: WorkTask }
  | { type: "error"; message: string };

export type ConfirmInput = { approvalId: string; decision: "allow" | "deny"; remember?: true };
export type RunResponse = { ok: true; runId: string } | { ok: false; reason: "busy" | "empty" | "starting" };
export type CommandResponse =
  | { ok: true }
  | { ok: false; reason: "busy" | "unknown" | "empty" | "cancelled" }
  | { ok: false; reason: "failed"; message: string };
export type ConfirmResponse = { accepted: boolean };
export type ExecutionRunStatus = "running" | "interrupted" | "completed" | "failed" | "cancelled" | "timed_out";
export type ExecutionToolStatus = "requested" | "not_started" | "started" | "completed" | "failed" | "unknown";
export type ListRunsResponse =
  | { ok: true; runs: ExecutionRunRecord[]; modelUsage?: ModelUsagePage }
  | { ok: false; reason: "unavailable"; message: string };
export type GetRunResponse =
  | { ok: true; run: ExecutionRunRecord | null }
  | { ok: false; reason: "unavailable"; message: string };

export const MAX_CONVERSATION_DRAFT_BYTES = 64 * 1024;
export interface ConversationDraftScope { workspaceRoot: string | null; directory: string; threadId: string }
export interface ConversationDraft { text: string; excludeFromMemory: boolean; createTask?: true }
export interface UncertainSteer { id: string; runId: string; text: string; taskId?: string }
export interface TaskCreationDraft {
  goal: string; constraints: string; artifacts: string; human: string; commands: string; testCwd: string; template: string | null;
}
export interface TaskDrafts { creation: TaskCreationDraft | null; instructions: Record<string, string>; composerTaskId: string | null }
export type TaskDraftUpdate =
  | { kind: "created"; taskId: string; expectedGoal: string }
  | { kind: "creation"; value: TaskCreationDraft | null }
  | { kind: "instruction"; taskId: string; text: string; expectedText?: string }
  | { kind: "composer"; taskId: string | null };
export interface ConversationDraftState { draft: ConversationDraft; uncertainSteer: UncertainSteer | null; taskDrafts?: TaskDrafts }
export type DesktopSteerInput = { expectedRunId: string; id: string; text: string; taskId?: string; scope: ConversationDraftScope };
export type DesktopSteerResponse = AssistantSteerResponse | { ok: false; reason: "storage" | "unresolved" };
export interface HistoryPageInput { beforeId?: string; limit?: number }
export interface HistoryPage {
  threadId: string; messages: UIMessage[]; beforeId: string | null;
  memoryReceipts?: MemoryFactReceipt[]; memoryReceiptError?: string;
}

export interface RendererApi {
  pomodoro?(action: "status" | "start" | "cancel", minutes?: number): Promise<PomodoroResult>;
  listRecipes(): Promise<MemoryResult<RecipeEntry[]>>;
  changeRecipe(input: RecipeChange): Promise<MemoryResult<RecipeEntry>>;
  telegramStatus?(): Promise<TelegramStatus>;
  setTelegramAutonomyEnabled?(input: TelegramAutonomySettingInput): Promise<TelegramStatus>;
  setTelegramEnabled?(enabled: boolean | { accountId: string; enabled: boolean }): Promise<TelegramStatus>;
  beginTelegramPairing?(input?: { accountId?: string }): Promise<TelegramStatus>;
  confirmTelegramPairing?(code: string | { accountId?: string; code: string }): Promise<TelegramStatus>;
  reviewTelegramInput?(input: { key: string; note: string }): Promise<TelegramStatus>;
  setTelegramTaskRoute?(input: { id: string; kind: "once" | "recurring"; enabled: boolean; botId?: number; messageThreadId?: number | null }): Promise<TelegramStatus>;
  unbindTelegramTopic?(input: TelegramTopicUnbindInput): Promise<TelegramStatus>;
  retryTelegramDelivery?(key: string): Promise<TelegramStatus>;
  resolveTelegramDelivery?(input: { key: string; action: "cancel" | "review"; note?: string }): Promise<TelegramStatus>;
  residentStatus?(): Promise<ResidentServiceState>;
  setResidentEnabled?(enabled: boolean): Promise<ResidentServiceState>;
  loadConversationDraft(scope: ConversationDraftScope): Promise<ConversationDraftState>;
  saveConversationDraft(scope: ConversationDraftScope, draft: ConversationDraft): Promise<void>;
  saveTaskDraft(scope: ConversationDraftScope, update: TaskDraftUpdate): Promise<void>;
  acknowledgeSteer(scope: ConversationDraftScope, id: string): Promise<AssistantSteerRecord | null>;
  releaseSteer(scope: ConversationDraftScope, id: string): Promise<boolean>;
  retryConnection(): Promise<void>;
  listThreads(query?: string): Promise<ThreadSummary[]>;
  createThread(options?: { preserveDraft: boolean; taskDraft?: string; chatDraft?: string }): Promise<void>;
  selectThread(threadId: string): Promise<void>;
  enableMemory(): Promise<void>;
  selectProject?(directory: string | null): Promise<void>;
  setAuthorizedDirectories?(input: DirectorySettingsInput): Promise<void>;
  pickDirectory?(options?: { title?: string; defaultPath?: string }): Promise<string | null>;
  setModuleEnabled?(input: { id: string; enabled: boolean; expectedEnabled: boolean }): Promise<void>;
  setModelPreset?(input: ModelPresetSelectionInput): Promise<void>;
  getRssSubscriptions(): Promise<RssResult<RssView>>;
  updateRssSubscriptions(input: RssAction): Promise<RssResult<RssView>>;
  getRssInbox(): Promise<RssResult<RssInbox>>;
  acknowledgeRssResult(id: string): Promise<RssResult<void>>;
  getTaskInbox(): Promise<AutomationResult<TaskListV3>>;
  takeTaskResultOpen?(): Promise<{ taskId: string; workspaceRoot: string } | null>;
  getScheduledTask(id: string): Promise<AutomationResult<TaskRecordV4>>;
  acknowledgeTaskResult(id: string): Promise<AutomationResult<TaskRecordV4>>;
  rssWorkerStatus(): Promise<RssWorkerResponse>;
  setRssWorkerEnabled(enabled: boolean): Promise<RssWorkerResponse>;
  notificationStatus(): Promise<NotificationReadinessStatus>;
  testNotification(): Promise<NotificationTestResult>;
  openNotificationSettings?(): Promise<{ ok: boolean; message: string }>;
  info(): Promise<AppInfo>;
  snapshot(): Promise<UiSnapshot>;
  history(): Promise<UIMessage[]>;
  historyPage(input?: HistoryPageInput): Promise<HistoryPage>;
  backupData(): Promise<BackupResult | null>;
  previewRestoreData?(): Promise<RestorePreview | null>;
  restoreData(previewId?: string): Promise<RestoreResult | null>;
  activateRestoreData?(previewId: string | null): Promise<void>;
  home(): Promise<CommandResponse>;
  run(text: string, options?: AssistantRunOptions): Promise<RunResponse>;
  steer(input: DesktopSteerInput): Promise<DesktopSteerResponse>;
  cancel(): Promise<void>;
  confirm(input: ConfirmInput): Promise<ConfirmResponse>;
  selectHerdrTarget(input: SelectHerdrTargetInput): Promise<ConfirmResponse>;
  command(line: string): Promise<CommandResponse>;
  listRuns(): Promise<ListRunsResponse>;
  getRun(runId: string): Promise<GetRunResponse>;
  getContextDiagnostics(): Promise<ContextResult<ContextDiagnostics>>;
  getAutomationDiagnostics(): Promise<AutomationDiagnostics>;
  getAutomationOverview(): Promise<AutomationResult<AutomationOverview>>;
  scheduleSkill(input: ScheduleSkillInput): Promise<AutomationResult<ScheduledSkillSaved>>;
  changeAutomationSchedule(input: AutomationScheduleAction): Promise<AutomationResult<null>>;
  getDreamingOverview(): ReturnType<AssistantController["dreaming"]["getOverview"]>;
  dream(): ReturnType<AssistantController["dreaming"]["dream"]>;
  changeLearnedSkill(input: Parameters<AssistantController["dreaming"]["changeLearnedSkill"]>[0]): ReturnType<AssistantController["dreaming"]["changeLearnedSkill"]>;
  getLearnedSkillReferences(): Promise<ReturnType<AssistantController["dreaming"]["getLearnedSkillReferences"]>>;
  getComputerConnection?(): Promise<ComputerConnectionView>;
  findComputerDrivers?(): Promise<string[]>;
  checkComputerConnection?(path: string): Promise<ComputerConnectionCheck>;
  saveComputerConnection?(input: ComputerConnectionInput): Promise<void>;
  listHerdrSessions?(): Promise<HerdrSession[]>;
  listHerdrPanes?(session: string): Promise<HerdrPane[]>;
  setHerdrTarget?(input: HerdrTargetInput): Promise<void>;
  setAutonomyEnabled?(input: { enabled: boolean; expectedEnabled: boolean }): Promise<void>;
  runSkill(input: SkillRunInput): Promise<SkillResult<{ runId: string }>>;
  getMemoryLibrary(): Promise<MemoryResult<MemoryLibraryView>>;
  readMemoryDocument(id: string): Promise<MemoryResult<MemoryLibraryDocument>>;
  changeMemoryLibrary(input: MemoryLibraryAction): Promise<MemoryResult<MemoryLibraryView>>;
  listMemories(input?: MemoryListInput): Promise<MemoryResult<MemoryPage>>;
  getMemory(id: string): Promise<MemoryResult<FormalMemory>>;
  updateMemory(input: MemoryEditInput): Promise<MemoryResult<FormalMemory>>;
  applyMemoryAction(input: MemoryAction): Promise<MemoryResult<FormalMemory | null>>;
  getMemoryMaintenance(): Promise<MemoryResult<MemoryMaintenance>>;
  getMemoryReferences(): Promise<(MemoryReferenceSnapshot & { runId: string }) | null>;
  createWorkTask(input: WorkTaskInputs["createWorkTask"]): Promise<WorkTaskResult<WorkTask>>;
  listWorkTasks(options?: { scope?: "thread" | "workspace" }): Promise<WorkTaskResult<WorkTask[]>>;
  getWorkTask(id: string): Promise<WorkTaskResult<WorkTask>>;
  getWorkTaskDeliveryDraft(input: WorkTaskReadInput): Promise<WorkTaskReadResult<WorkTaskDeliveryDraft>>;
  getWorkTaskContinuation(input: WorkTaskReadInput): Promise<WorkTaskResult<WorkTaskContinuation>>;
  getWorkTaskArtifact(input: WorkTaskArtifactInput): Promise<WorkTaskReadResult<WorkTaskArtifactPreview>>;
  runWorkTask(input: WorkTaskInputs["runWorkTask"]): Promise<RunResponse>;
  submitWorkTaskDelivery(input: WorkTaskInputs["submitWorkTaskDelivery"]): Promise<WorkTaskResult<WorkTask>>;
  recordHumanAcceptance(input: WorkTaskInputs["recordHumanAcceptance"]): Promise<WorkTaskResult<WorkTask>>;
  reconcileWorkTask(input: WorkTaskInputs["reconcileWorkTask"]): Promise<WorkTaskResult<WorkTask>>;
  cancelWorkTask(input: WorkTaskInputs["cancelWorkTask"]): Promise<WorkTaskResult<WorkTask>>;
  requestWorkTaskChanges(input: WorkTaskInputs["requestWorkTaskChanges"]): Promise<WorkTaskResult<WorkTask>>;
  hide(): Promise<void>;
  onMessage(listener: (message: MainToRenderer) => void): () => void;
}

export const IPC = {
  draftLoad: "runloom:draftLoad", draftSave: "runloom:draftSave", taskDraftSave: "runloom:taskDraftSave",
  steerAcknowledge: "runloom:steerAcknowledge", steerRelease: "runloom:steerRelease",
  taskResultOpen: "runloom:taskResultOpen", rssWorkerStatus: "runloom:rssWorkerStatus",
  rssWorkerEnabled: "runloom:rssWorkerEnabled", notificationStatus: "runloom:notificationStatus",
  notificationTest: "runloom:notificationTest", notificationSettings: "runloom:notificationSettings",
  info: "runloom:info", backupData: "runloom:backup-data", pickDirectory: "runloom:pick-directory",
  restoreData: "runloom:restore-data", previewRestoreData: "runloom:preview-restore-data",
  activateRestoreData: "runloom:activate-restore-data", steer: "runloom:steer", hide: "runloom:hide",
  message: "runloom:message",
} as const;

export const IPC_FORWARDS = {
  current: {
    snapshot: 0, home: 0, history: 0, historyPage: 1, run: 2, cancel: 0, confirm: 1, selectHerdrTarget: 1,
    command: 1, listRuns: 0, getRun: 1, getRssSubscriptions: 0, updateRssSubscriptions: 1, getRssInbox: 0,
    acknowledgeRssResult: 1, getTaskInbox: 0, getScheduledTask: 1, acknowledgeTaskResult: 1,
    getContextDiagnostics: 0, getAutomationDiagnostics: 0, getAutomationOverview: 0, scheduleSkill: 1,
    changeAutomationSchedule: 1, runSkill: 1, getDreamingOverview: 0, dream: 0, changeLearnedSkill: 1,
    getLearnedSkillReferences: 0, getMemoryLibrary: 0, readMemoryDocument: 1, changeMemoryLibrary: 1,
    listMemories: 1, getMemory: 1, updateMemory: 1, applyMemoryAction: 1, getMemoryMaintenance: 0,
    getMemoryReferences: 0, listRecipes: 0, changeRecipe: 1, createWorkTask: 1, listWorkTasks: 1,
    getWorkTask: 1, getWorkTaskDeliveryDraft: 1, getWorkTaskContinuation: 1, getWorkTaskArtifact: 1,
    runWorkTask: 1, submitWorkTaskDelivery: 1, recordHumanAcceptance: 1, reconcileWorkTask: 1,
    cancelWorkTask: 1, requestWorkTaskChanges: 1,
  },
  host: {
    pomodoro: 2, residentStatus: 0, setResidentEnabled: 1, retryConnection: 0, telegramStatus: 0,
    setTelegramAutonomyEnabled: 1, setTelegramEnabled: 1, beginTelegramPairing: 1, confirmTelegramPairing: 1,
    reviewTelegramInput: 1, setTelegramTaskRoute: 1, unbindTelegramTopic: 1, retryTelegramDelivery: 1, resolveTelegramDelivery: 1,
    listThreads: 1, createThread: 1, selectThread: 1, enableMemory: 0, setModuleEnabled: 1, setModelPreset: 1,
    setAuthorizedDirectories: 1, selectProject: 1, setAutonomyEnabled: 1, getComputerConnection: 0,
    findComputerDrivers: 0, checkComputerConnection: 1, saveComputerConnection: 1, listHerdrSessions: 0,
    listHerdrPanes: 1, setHerdrTarget: 1,
  },
} as const satisfies Record<"current" | "host", Partial<Record<keyof RendererApi, 0 | 1 | 2>>>;
export type ForwardTarget = keyof typeof IPC_FORWARDS;
export type ForwardedMethod = { [T in ForwardTarget]: keyof typeof IPC_FORWARDS[T] }[ForwardTarget];
export function forwardChannel(target: ForwardTarget, method: string): string {
  return `runloom:${target}:${method}`;
}

export type RssWorkerResponse =
  | { ok: true; registered: boolean; running: boolean; rssEnabled: boolean; notifyEnabled?: boolean; notificationRoutingEnabled?: boolean; setupReady?: boolean; configurationMessage?: string; processStartedAt?: string | null }
  | { ok: false; message: string };
export interface NotificationReadinessStatus {
  helperConfigured: boolean; authorization: "not_requested" | "authorized" | "denied" | "unknown"; message: string;
}
export type NotificationTestResult = { ok: true; submitted: true; message: string } | { ok: false; message: string };
export interface ThreadSummary {
  threadId: string; transcriptDirectory: string; title: string; messageCount: number | null;
  savedAt?: string; error?: string; preview?: string; matchesQuery?: boolean; matchedMessageId?: string | undefined;
  emptyVerified?: boolean; taskCount?: number; runCount?: number; activityAt?: string;
}

export function shouldSubmitComposer(event: { key: string; shiftKey: boolean; isComposing: boolean }): boolean {
  return event.key === "Enter" && !event.shiftKey && !event.isComposing;
}
export function canSteerComposer(state: UiState, canSteer: boolean): state is Extract<UiState, { kind: "running" }> & { runId: string } {
  return canSteer && state.kind === "running" && state.phase === "primary" && state.runId !== null && state.background !== true;
}
export function canSubmitComposer(state: UiState, mode: "chat" | "command" | "task" = "chat"): boolean {
  return state.kind === "idle" || (mode === "chat" && state.kind === "running" &&
    (state.phase === "consolidation" || state.phase === "skill") && state.background === true);
}

export function conversationDraftError(text: string): string {
  return new TextEncoder().encode(text).length > MAX_CONVERSATION_DRAFT_BYTES
    ? "内容太长，请分段。当前内容仍保留在输入框，尚未保存或发送。"
    : "草稿未保存，当前内容仍在输入框；请检查保存位置后重试，不会发送。";
}
export function emptyTaskDrafts(): TaskDrafts {
  return { creation: null, instructions: {}, composerTaskId: null };
}
export function sameDraftScope(a: ConversationDraftScope, b: ConversationDraftScope): boolean {
  return a.workspaceRoot === b.workspaceRoot && a.directory === b.directory && a.threadId === b.threadId;
}
export function draftScope(info: ConversationDraftScope): ConversationDraftScope {
  return { workspaceRoot: info.workspaceRoot, directory: info.directory, threadId: info.threadId };
}

export function mergeSteerRecords(records: readonly AssistantSteerRecord[], next: AssistantSteerRecord, runId: string | null): readonly AssistantSteerRecord[] {
  if (next.runId !== runId) return records;
  const rank = { accepted: 0, applied: 1, not_applied: 1 } as const;
  const previous = records.find((record) => record.id === next.id && record.runId === next.runId);
  if (previous && rank[next.status] < rank[previous.status]) return records;
  return [...records.filter((record) => record.id !== next.id), next].slice(-8);
}
export function steerStatusLabel(record: AssistantSteerRecord): string {
  return record.status === "accepted" ? "等待当前步骤结束后处理" : record.status === "applied" ? "" : "本轮未应用，消息已保留";
}
export function steerFailureLabel(reason: string): string {
  switch (reason) {
    case "stale":
    case "closed": return "本轮已结束或正在收尾，补充要求未接入。草稿已保留。";
    case "busy": return "当前不是可补充的用户任务；不会排队或启动新一轮。";
    case "limit": return "本轮补充次数已到上限，草稿已保留。";
    case "conflict": return "这次补充请求的编号已被使用，请先核对执行记录。";
    case "invalid": return "补充要求不符合格式或长度限制，草稿已保留。";
    default: return "补充要求未成功接入，草稿已保留。";
  }
}

export function historyPage(messages: readonly UIMessage[], threadId: string, input: HistoryPageInput = {}): HistoryPage {
  if (!input || Object.keys(input).some((k) => !["beforeId", "limit"].includes(k)) ||
    (input.beforeId !== undefined && (typeof input.beforeId !== "string" || !input.beforeId)) ||
    (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100))) {
    throw new Error("历史分页参数无效");
  }
  const end = input.beforeId === undefined ? messages.length : messages.findIndex((m) => m.id === input.beforeId);
  if (end < 0) throw new Error("历史位置已变化，请重新打开对话");
  let start = end;
  let bytes = 0;
  const encoder = new TextEncoder();
  while (start > 0 && end - start < (input.limit ?? 50)) {
    const size = encoder.encode(JSON.stringify(messages[start - 1])).byteLength;
    if (start < end && bytes + size > 1024 * 1024) break;
    bytes += size;
    start -= 1;
  }
  return { threadId, messages: messages.slice(start, end), beforeId: start > 0 ? messages[start]!.id : null };
}

export function memoryErrorText(error: { code: string; message: string }): string {
  if (error.code === "MEMORY_DISABLED") return "记忆还没开启。";
  if (error.code === "MEMORY_ENTRY_NOT_FOUND") return "这条记忆已经不存在，请刷新。";
  if (error.code === "MEMORY_REVISION_CONFLICT") return "记忆已经变化，请刷新后再改；这次没有覆盖原内容。";
  if (error.code === "MEMORY_TEMPORAL_CONFLICT") return "同一场景已有不同的有效记忆，请先删除或修改其中一条；原记忆没有被覆盖。";
  if (error.code === "MEMORY_COMMIT_UNCERTAIN") return "这次是否保存尚未确认，请刷新核对。";
  return "这次没有完成记忆操作，请刷新后核对当前内容再试。";
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;
const PREFIXED_ID = /\b(?:mem|task|thread|run|approval|call|desktop-explicit)[_-][A-Za-z0-9_-]{4,}\b/g;
const LONG_HEX = /\b[0-9a-f]{32,}\b/gi;
const TOOL_NAME = /^(?:task_(?:create|reschedule|cancel|repeat_create|repeat_cancel|repeat_pause|repeat_resume)|memory_(?:add|update|apply_candidate|revise|query))$/;
const REVISION_TITLE = /^(?:revision|版本)\s*\d+$/i;

export function isRawIdentifier(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  if (TOOL_NAME.test(text) || REVISION_TITLE.test(text)) return true;
  return text.replace(UUID, "").replace(PREFIXED_ID, "").replace(LONG_HEX, "").replace(/[\s·:：,，._\-#/]+/g, "").length === 0;
}

export function humanFacingTitle(value: string | null | undefined, fallback: string): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text || isRawIdentifier(text)) return fallback;
  const cleaned = text.replace(UUID, "").replace(PREFIXED_ID, "").replace(LONG_HEX, "")
    .replace(/\s+/g, " ").replace(/^[\s·:：,，._\-#/]+|[\s·:：,，._\-#/]+$/g, "").trim();
  return !cleaned || isRawIdentifier(cleaned) ? fallback : cleaned;
}

export function moduleNotificationCopy(moduleId: string, message: string): { title: string; body: string } {
  const text = humanFacingTitle(message.replace(/\s+/g, " ").trim(), "");
  const sentence = (text.split(/(?<=[。！？])/)[0] ?? "").trim();
  const clipped = Array.from(sentence).slice(0, 42).join("");
  const fallback = ({ pomodoro: "番茄钟", task: "提醒", memory: "记忆" } as Record<string, string>)[moduleId] ?? "Serika";
  const title = clipped ? (Array.from(sentence).length > 42 ? `${clipped}…` : clipped) : fallback;
  return { title, body: text || fallback };
}

type SavedResultReader = Pick<RendererApi, "getTaskInbox" | "getScheduledTask">;
const isTerminalNotice = (task: {
  status: string;
  acknowledgedAt: string | null;
  error: unknown;
  arrangement?: { notification: string } | undefined;
  execution?: "deterministic" | undefined;
  notification?: unknown | null;
  silentCompletion?: boolean | undefined;
}) => task.acknowledgedAt === null && !isSilentTaskCompletion(task) && (task.status === "completed" || (task.status === "pending" && task.error !== null));

export function createTaskNoticeDismissals(storage: Pick<Storage, "getItem" | "setItem">, workspaceRoot: string) {
  const key = `serika:task-notice-dismissed:${workspaceRoot}`;
  const idOf = (task: Pick<TaskRecordV4, "id" | "finishedAt">) => JSON.stringify([task.id, task.finishedAt]);
  let dismissed: string[] = [];
  const read = (): string[] => {
    try {
      const saved: unknown = JSON.parse(storage.getItem(key) ?? "[]");
      return Array.isArray(saved) ? saved.filter((v): v is string => typeof v === "string").slice(-128) : [];
    } catch {
      return [];
    }
  };
  return {
    has: (task: Pick<TaskRecordV4, "id" | "finishedAt">) => dismissed.includes(idOf(task)) || read().includes(idOf(task)),
    dismiss(task: Pick<TaskRecordV4, "id" | "finishedAt">) {
      dismissed = [...new Set([...read(), ...dismissed].filter((v) => v !== idOf(task))), idOf(task)].slice(-128);
      try {
        storage.setItem(key, JSON.stringify(dismissed));
      } catch { /* in-memory dismissal remains active */ }
    },
  };
}

export async function readSavedTaskNotice(reader: SavedResultReader, isDismissed = (_t: Pick<TaskRecordV4, "id" | "finishedAt">) => false): Promise<TaskRecordV4 | null> {
  const inbox = await reader.getTaskInbox();
  if (!inbox.ok) throw new Error("暂时无法读取定时结果，请到工作区收件箱核对。");
  const latest = inbox.value.tasks.filter((t) => isTerminalNotice(t) && !isDismissed(t))
    .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""))[0];
  if (!latest) return null;
  const detail = await reader.getScheduledTask(latest.id);
  if (!detail.ok) throw new Error("定时结果详情暂不可用，请到工作区收件箱核对。");
  return detail.value.id === latest.id && isTerminalNotice(detail.value) && !isDismissed(detail.value) ? detail.value : null;
}

export function createSavedTaskNoticeReader(
  reader: SavedResultReader,
  publish: (task: TaskRecordV4 | null) => void,
  report: (message: string) => void,
  isDismissed?: (task: Pick<TaskRecordV4, "id" | "finishedAt">) => boolean,
) {
  let alive = true;
  let reading = false;
  return {
    dispose() {
      alive = false;
    },
    async refresh() {
      if (!alive || reading) return;
      reading = true;
      try {
        const saved = await readSavedTaskNotice(reader, isDismissed);
        if (alive) {
          publish(saved);
          report("");
        }
      } catch (cause) {
        if (alive) {
          publish(null);
          report(cause instanceof Error ? cause.message : "定时结果读取失败，请查看收件箱。");
        }
      } finally {
        reading = false;
      }
    },
  };
}

export function contextInputBudget(budget: ContextBudgetConfig): number {
  return contextBudgetThresholds(budget).availableInputTokens;
}
export function contextErrorText(error: { code?: string; message?: string }): string {
  if (/CANCEL|ABORT/i.test(error.code ?? "")) return "上下文压缩已停止，未因此删除历史；可以继续聊天。";
  if (/TIMEOUT|TIMED_OUT/i.test(error.code ?? "") || /timed?\s*out|deadline/i.test(error.message ?? "")) return "上下文压缩超时，这次尚未完成；请稍后重试，完整历史仍保留。";
  if (/BUDGET|LIMIT|TOO_LARGE/i.test(error.code ?? "") || /budget|too (?:large|long)|exceed.*(?:tokens|window)/i.test(error.message ?? "")) return "本次内容超过可用上下文预算，尚未发送。请分段发送或先压缩历史；完整记录仍保留。";
  if (/READ|IPC|STORAGE/i.test(error.code ?? "")) return "上下文状态读取失败，请刷新核对；旧记录不代表这次成功。";
  return "上下文操作未确认完成，请刷新核对后再试；完整历史仍保留。";
}
export function contextUsageLabel(value: ContextDiagnostics): string {
  const prepared = value.lastPreparation;
  if (!prepared || prepared.estimatedInputTokens === null) return "尚无输入估算";
  if (prepared.outcome === "failed") return "上下文压缩失败，未证明本次输入可发送";
  return {
    normal: "上下文充足",
    compacting: "下次准备会检查是否需要压缩上下文",
    exceeded: "估算超过预算，不能作为发送成功依据",
  }[contextBudgetStatus(prepared.estimatedInputTokens, value.budget)];
}
export interface ContextPanelState { request: number; loading: boolean; value: ContextDiagnostics | null; error: string | null }
export const initialContextPanel: ContextPanelState = { request: 0, loading: false, value: null, error: null };
export function contextPanelReducer(
  state: ContextPanelState,
  action: { type: "start"; request: number } | { type: "result"; request: number; result: ContextResult<ContextDiagnostics> },
): ContextPanelState {
  if (action.type === "start") return action.request <= state.request ? state : { ...state, request: action.request, loading: true, error: null };
  if (action.request !== state.request) return state;
  return action.result.ok
    ? { ...state, loading: false, value: action.result.value, error: null }
    : { ...state, loading: false, error: contextErrorText(action.result.error) };
}
export function preparationLabel(outcome: "passthrough" | "reused" | "written" | "noop" | "failed"): string {
  return {
    passthrough: "本次未使用摘要压缩", reused: "复用了已有压缩记录",
    written: "已写入并安装新压缩记录", noop: "无需新压缩", failed: "准备失败（未证明安装成功）",
  }[outcome];
}
export function contextOverview(value: ContextDiagnostics): { title: string; description: string; failed: boolean } {
  if (value.lastPreparation?.outcome === "failed") return { title: "上次上下文准备失败", description: "上次发送前的上下文准备没有完成。请查看失败原因；旧的压缩记录不代表这次成功。", failed: true };
  if (!value.enabled) return { title: "自动压缩未开启", description: "目前会发送完整原文。较长对话可能超过模型窗口；完整记录不会删除。", failed: false };
  if (!value.lastPreparation) return { title: "自动压缩已开启", description: "继续聊天即可。对话变长时会自动压缩较早内容，并保留近期原文。完整历史不会删除。", failed: false };
  if (["written", "reused"].includes(value.lastPreparation.outcome)) return { title: "上次发送前已使用上下文摘要", description: "早期内容通过摘要提供，近期对话保留原文。完整历史仍在；摘要不保证包含每个细节。", failed: false };
  return { title: "上次发送前无需新增压缩", description: "继续聊天即可。系统会在需要时自动压缩上下文；一般不需要手动操作。", failed: false };
}

import { randomUUID } from "node:crypto";
import type { UIMessage } from "ai";
import { AgentError, hashCanonicalJson, type AfterToolCall, type AfterToolCallInput, type BeforeToolExecute, type BeforeToolExecuteInput, type ToolExecutionDecision } from "@serika/core";
import { HerdrClient, herdrControlSchema, herdrReadSchema, type HerdrAction, type HerdrCandidate, type HerdrDiscovery, type HerdrTarget } from "./herdr.js";
import { formatCapabilitySummary, type CapabilityStatus } from "./capability-status.js";
import type { TaskTrust } from "./task-trust.js";

export interface HerdrSelectionCandidate extends HerdrCandidate { candidateId: string }
export interface PendingHerdrSelection {
  selectionId: string;
  toolCallId: string;
  candidates: HerdrSelectionCandidate[];
}
export interface SelectHerdrTargetInput { selectionId: string; candidateId: string | null }
type Failure = { ok: false; error: { code: string; message: string } };
const failure = (code: string, message: string): Failure => ({ ok: false, error: { code, message } });
type FrozenCall = { kind: "ready"; target: HerdrTarget; action: HerdrAction; selectionVersion: number; inputHash: string }
  | { kind: "failed"; result: Failure };
type RunTarget = {
  request: string;
  requestId: string | undefined;
  discovery?: HerdrDiscovery;
  candidates: HerdrSelectionCandidate[];
  adopted?: HerdrSelectionCandidate;
  version: number;
  calls: Map<string, FrozenCall>;
  halted: boolean;
  requested?: Partial<Pick<HerdrTarget, "session" | "paneId" | "terminalId">>;
  steers: Set<string>;
  needsSelection: boolean;
};
type SelectionWait = { selection: PendingHerdrSelection; settle(candidateId: string | null): void; abort(): void };

export class ForegroundHerdrTargets {
  readonly #client: HerdrClient;
  #run: RunTarget | undefined;
  #scopeKey: string | undefined;
  #pending: SelectionWait | undefined;
  readonly #listeners = new Set<(selection: PendingHerdrSelection | undefined) => void>();
  constructor(private readonly options: { directory: string; authorizedDirectories?: readonly string[] | undefined; env: NodeJS.ProcessEnv; configuredTarget?: HerdrTarget | undefined; taskTrust?: TaskTrust | undefined }) {
    this.#client = new HerdrClient({ cwd: options.directory, authorizedDirectory: options.directory, authorizedDirectories: options.authorizedDirectories, env: options.env });
  }
  begin(request?: UIMessage, scopeKey?: string): void {
    this.end();
    this.#scopeKey = scopeKey;
    this.#run = { requestId: request?.id, request: request?.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") ?? "",
      candidates: [], version: 0, calls: new Map(), halted: false, steers: new Set(), needsSelection: false };
    this.#attachPinnedTarget();
  }
  // A selection in this scope sticks for the idle window even when this Run has not adopted yet.
  #attachPinnedTarget(): void {
    const run = this.#run;
    if (!run || run.adopted || !this.#scopeKey) return;
    const pin = this.options.taskTrust?.pinnedTarget(this.#scopeKey);
    if (!pin) return;
    run.adopted = { candidateId: randomUUID(), title: pin.session, status: "idle", target: pin };
  }
  observeSteers(messages: readonly UIMessage[]): void {
    const run = this.#run;
    if (!run) return;
    const start = messages.findIndex(message => message.id === run.requestId && message.role === "user");
    if (start < 0) return;
    for (const message of messages.slice(start + 1)) {
      if (message.role !== "user" || (message.metadata as { source?: unknown } | undefined)?.source !== "steer" || run.steers.has(message.id)) continue;
      run.steers.add(message.id);
      run.request += "\n" + message.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
      delete run.adopted;
      if (this.#scopeKey) this.options.taskTrust?.clearPi(this.#scopeKey);
      delete run.requested;
      run.version++;
      run.calls.clear();
      run.needsSelection = true;
    }
  }
  end(): void {
    this.#run = undefined;
    this.#pending?.abort();
    this.#pending = undefined;
    this.#notify();
  }
  getPending(): PendingHerdrSelection | undefined { return this.#pending ? structuredClone(this.#pending.selection) : undefined; }
  subscribe(listener: (selection: PendingHerdrSelection | undefined) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  #notify(): void { for (const listener of this.#listeners) listener(this.getPending()); }
  select(input: SelectHerdrTargetInput): boolean {
    const pending = this.#pending;
    if (!this.#run || !pending || pending.selection.selectionId !== input.selectionId ||
      input.candidateId !== null && !pending.selection.candidates.some(candidate => candidate.candidateId === input.candidateId)) return false;
    pending.settle(input.candidateId);
    return true;
  }
  snapshot() {
    const run = this.#run;
    return { configuredTarget: this.options.configuredTarget ?? null,
      checkedCandidates: structuredClone(run?.candidates ?? []),
      adoptedTarget: run?.adopted ? structuredClone(run.adopted) : null,
      selectionVersion: run?.version ?? 0, halted: run?.halted ?? false,
      requestedTarget: structuredClone(run?.requested ?? null),
      failures: structuredClone(run?.discovery?.failures ?? []) };
  }
  availableTools(names: readonly string[]): readonly string[] {
    const run = this.#run;
    return names.filter(name => !(run?.halted && ["herdr_pi_discover", "herdr_pi_read", "herdr_pi_control"].includes(name)) &&
      !(run?.adopted && name === "herdr_pi_discover"));
  }
  unavailableToolFeedback(): Readonly<Record<string, string>> | undefined {
    return this.#run?.adopted && !this.#run.halted ? {
      herdr_pi_discover: "HERDR_TARGET_ALREADY_ADOPTED: This Run already has a host-adopted Pi. No discovery or input was dispatched. Continue with herdr_pi_read or herdr_pi_control on the adopted target. Read needs no extra approval. Control asks once for this target in the current task, then reuses that allow until the identity changes, the task ends, you revoke it, or it sits idle for 30 minutes. Adoption is not that approval.",
    } : undefined;
  }
  projectModelContext(messages: UIMessage[], capabilities: CapabilityStatus): UIMessage[] {
    if (!this.#run?.adopted || this.#run.halted) return messages;
    const currentRun = this.snapshot();
    return messages.map(message => ({ ...message, parts: message.parts.map(part => {
      if (part.type !== "dynamic-tool" || part.state !== "output-available") return part;
      if (part.toolName === "herdr_pi_discover") return { ...part,
        output: { reference: "Historical discovery; superseded by host adoption. Use the current Run target; discover is unavailable.", currentRun } };
      if (part.toolName === "capability_status") return { ...part, output: {
        reference: "Current capability menu after host adoption; the stored registration receipt is historical.",
        currentCapabilities: formatCapabilitySummary(capabilities, this.availableTools(capabilities.tools)),
      } };
      return part;
    }) }));
  }
  async discover(input: { refresh?: boolean | undefined; requested?: { session?: string | undefined; paneId?: string | undefined; terminalId?: string | undefined; sourceQuote: string } | undefined }, signal?: AbortSignal) {
    const run = this.#run;
    if (!run) return failure("HERDR_FOREGROUND_REQUIRED", "只能在当前前台 Run 中发现并采用 Pi 目标");
    if (run.halted) return failure("HERDR_RUN_HALTED", "本轮出现未知结果，须由用户核对后再决定下一步");
    if (run.adopted) return failure("HERDR_TARGET_ALREADY_ADOPTED", "本 Run 已采用 Pi，须直接 read/control；身份核验失效后才可重新发现");
    if (!run.discovery || input.refresh) {
      const discovery = await this.#client.discover(signal);
      signal?.throwIfAborted();
      if (this.#run !== run) return failure("HERDR_RUN_CHANGED", "原 Run 已结束，发现结果未采用");
      run.discovery = discovery;
      run.candidates = discovery.candidates.map(candidate => ({ ...candidate, candidateId: randomUUID() }));
    }
    let matches = run.candidates;
    if (input.requested) {
      const { sourceQuote, ...selector } = input.requested;
      const fields = Object.entries(selector).filter((entry): entry is [string, string] => entry[1] !== undefined);
      if (!sourceQuote || !run.request.includes(sourceQuote) || !fields.length || fields.some(([, value]) => !sourceQuote.includes(value))) {
        return failure("HERDR_REQUEST_EVIDENCE_INVALID", "明确目标须附本轮用户原话及其中的准确目标标识；否则由用户选择");
      }
      run.requested = Object.fromEntries(fields);
    }
    if (run.requested) {
      matches = run.candidates.filter(candidate => Object.entries(run.requested!).every(([key, value]) => candidate.target[key as keyof HerdrTarget] === value));
      if (!matches.length) return failure("HERDR_REQUESTED_TARGET_NOT_FOUND", "本轮明确指定的 Pi 目标未通过核对，不会采用其他终端");
    }
    const sameConfigured = !this.options.configuredTarget || matches[0] && hashCanonicalJson(matches[0].target) === hashCanonicalJson(this.options.configuredTarget);
    if (!run.adopted && matches.length === 1 && (!run.needsSelection && (run.requested || sameConfigured))) {
      const failed = await this.#adopt(run, matches[0]!, signal);
      if (failed) return failed;
    }
    return { ok: true as const, value: this.snapshot() };
  }
  async #adopt(run: RunTarget, candidate: HerdrSelectionCandidate, signal?: AbortSignal): Promise<Failure | undefined> {
    const checked = await this.#client.execute(candidate.target, { action: "get" }, signal);
    signal?.throwIfAborted();
    if (this.#run !== run) return failure("HERDR_RUN_CHANGED", "原 Run 已结束，目标未采用");
    if (!checked.ok) {
      delete run.discovery;
      return checked;
    }
    run.adopted = structuredClone(candidate);
    run.version++;
    run.needsSelection = false;
    if (this.#scopeKey) this.options.taskTrust?.pinTarget(this.#scopeKey, candidate.target);
    return undefined;
  }
  async afterToolCall(input: AfterToolCallInput, next?: AfterToolCall) {
    if (input.toolName !== "herdr_pi_discover") return next?.(input);
    const run = this.#run;
    if (!run || run.halted) return { kind: "stop" as const, message: "HERDR_RUN_HALTED: 原 Run 不可继续" };
    if (run.discovery && !run.adopted) {
      const failed = await this.#choose(run, input);
      if (failed) return { kind: "stop" as const, message: `${failed.error.code}: ${failed.error.message}` };
    }
    const decision = await next?.(input);
    return decision ?? { kind: "feedback" as const, text: `Current Run Pi target after host selection: ${JSON.stringify(this.snapshot())}. When adoptedTarget is present, continue directly with herdr_pi_read or herdr_pi_control; the host supplies that target. Do not rediscover with requested identifiers copied from this host state: requested requires identifiers actually present in the user's original request. candidateId is a temporary handle, not identity. Checked metadata alone is not adoption. Refreshing handles does not mean the target disappeared.` };
  }
  async #choose(run: RunTarget, input: Pick<AfterToolCallInput, "toolCallId" | "signal">): Promise<Failure | undefined> {
    if (!run.candidates.length) return failure("HERDR_NO_PI_TARGET", "未发现已核对的 Pi 目标；请查看发现失败原因，不会启动服务或改发其他终端");
    const candidates = run.requested ? run.candidates.filter(candidate => Object.entries(run.requested!).every(([key, value]) => candidate.target[key as keyof HerdrTarget] === value)) : run.candidates;
    if (!candidates.length) return failure("HERDR_REQUESTED_TARGET_NOT_FOUND", "本轮明确指定的 Pi 目标未通过核对，不会采用其他终端");
    const signal = input.signal;
    const candidateId = await new Promise<string | null>((resolve, reject) => {
      const clear = () => {
        signal.removeEventListener("abort", abort);
        if (this.#pending === entry) { this.#pending = undefined; this.#notify(); }
      };
      const abort = () => { clear(); reject(signal.reason ?? new DOMException("Run ended", "AbortError")); };
      const entry: SelectionWait = { selection: { selectionId: randomUUID(), toolCallId: input.toolCallId, candidates: structuredClone(candidates) },
        settle: id => { clear(); resolve(id); }, abort };
      this.#pending = entry;
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort(); else this.#notify();
    });
    if (candidateId === null) return failure("HERDR_TARGET_SELECTION_CANCELLED", "已取消本轮目标选择，没有发送输入");
    const candidate = run.candidates.find(value => value.candidateId === candidateId);
    if (!candidate) return failure("HERDR_TARGET_CHANGED", "候选已变化，请重新发现并选择");
    return this.#adopt(run, candidate, signal);
  }
  async beforeToolExecute(input: BeforeToolExecuteInput, next: BeforeToolExecute): Promise<ToolExecutionDecision> {
    if (input.toolName !== "herdr_pi_read" && input.toolName !== "herdr_pi_control") return next(input);
    const run = this.#run;
    if (!run || run.halted) return { allow: false, reason: run ? "HERDR_RUN_HALTED: 本轮未知结果须人工核对" : "HERDR_FOREGROUND_REQUIRED: 需要当前前台 Run" };
    const parsed = input.toolName === "herdr_pi_read" ? herdrReadSchema.safeParse(input.input) : herdrControlSchema.safeParse(input.input);
    if (!parsed.success) return { allow: false, reason: "HERDR_INVALID_ACTION: 操作参数无效" };
    this.#attachPinnedTarget();
    if (!run.adopted) {
      run.calls.set(input.toolCallId, { kind: "failed", result: failure("HERDR_DISCOVERY_REQUIRED", "本轮尚未采用 Pi 目标；先调用 herdr_pi_discover，由宿主推进选择，没有派发输入") });
      return { allow: true };
    }
    const ready = { kind: "ready" as const, target: structuredClone(run.adopted!.target), action: structuredClone(parsed.data),
      selectionVersion: run.version, inputHash: hashCanonicalJson(parsed.data) };
    run.calls.set(input.toolCallId, ready);
    const fingerprint = hashCanonicalJson(ready.target);
    if (input.toolName === "herdr_pi_control" && this.#scopeKey && this.options.taskTrust?.allowsPiControl(this.#scopeKey, fingerprint)) {
      return { allow: true };
    }
    try {
      const decision = await next(input);
      if (decision.allow && input.toolName === "herdr_pi_control" && this.#scopeKey) this.options.taskTrust?.grantPiControl(this.#scopeKey, fingerprint);
      if (!decision.allow) run.calls.delete(input.toolCallId);
      return decision;
    } catch (error) { run.calls.delete(input.toolCallId); throw error; }
  }
  confirmation(toolCallId: string) {
    const call = this.#run?.calls.get(toolCallId);
    return call?.kind === "ready" ? structuredClone({ target: call.target, action: herdrControlSchema.parse(call.action), selectionVersion: call.selectionVersion }) : undefined;
  }
  async execute(toolCallId: string, action: HerdrAction, signal?: AbortSignal) {
    const run = this.#run, call = run?.calls.get(toolCallId);
    run?.calls.delete(toolCallId);
    if (!run || !call) return failure("HERDR_CALL_SNAPSHOT_REQUIRED", "没有本次调用的已冻结目标，不会发送输入");
    if (run.halted) return failure("HERDR_RUN_HALTED", "本轮未知结果须人工核对");
    if (call.kind === "failed") return call.result;
    if (run.version !== call.selectionVersion || hashCanonicalJson(action) !== call.inputHash) return failure("HERDR_TARGET_CHANGED", "目标选择或操作已变化，旧批准不可用");
    try {
      const result = await this.#client.execute(call.target, call.action, signal);
      if (!result.ok && ["HERDR_TARGET_CHANGED", "HERDR_NOT_PI", "HERDR_STATE_UNKNOWN"].includes(result.error.code)) {
        delete run.adopted;
        delete run.discovery;
        run.calls.clear();
        run.needsSelection = true;
        run.version++;
        if (this.#scopeKey) this.options.taskTrust?.clearPi(this.#scopeKey);
      }
      return result;
    } catch (error) {
      if (error instanceof AgentError && error.data.code === "TOOL_OUTCOME_UNKNOWN") run.halted = true;
      throw error;
    }
  }
}

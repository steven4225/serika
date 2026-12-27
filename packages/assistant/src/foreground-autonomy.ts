import type { UIMessage } from "ai";

/** Host policy for explicitly authorized desktop primary Runs. No execution loop. */
export const AUTONOMOUS_MAX_STEPS = 128;
export const AUTONOMOUS_TOTAL_TIMEOUT_MS = 30 * 60_000;
export const AUTONOMOUS_SHELL_TIMEOUT_MS = 10 * 60_000;

export const FOREGROUND_MARKDOWN_STYLE_INSTRUCTIONS =
  "For short replies, answer directly in plain prose without unnecessary headings or filler. " +
  "When writing multi-section analyses, plans, or summaries, or creating/editing .md deliverables (via write_file/edit_file), lead with the conclusion, organize sections with clear ##/### headings, use GFM tables for comparisons or status, use - [ ] checklists for actionable next steps, tag fenced code blocks with a language (e.g., ts, sh, json, diff), and use GFM callouts (> [!NOTE], > [!TIP], > [!IMPORTANT], > [!WARNING]) sparingly for high-signal notices. " +
  "Avoid excessive bolding and hollow boilerplate; never sacrifice factual, source, or tool-receipt accuracy for formatting.";

export const FOREGROUND_INSTRUCTIONS =
  "Carry the current foreground task through its remaining authorized steps and verification in this AgentLoop. " +
  "Use the original request, continuation context, and accepted same-Run corrections. Investigate current capabilities, directories, targets, and relevant files with available read-only diagnostics before claiming a host or configuration block. " +
  "After approval of the current call, continue the task without asking whether to continue. " +
  "When a genuine user decision, ambiguity resolution, or out-of-grant choice is required, present brief, concrete options so the user can decide in one short reply; when the user replies briefly (for example choosing an option number/label or confirming), bind that choice to the open decision, nextStep, and original goal and complete the remaining authorized execution and verification without asking the user to restate the task. " +
  "Reuse observed discovery and completed results while the target, environment and authorization remain applicable; recheck when they change. Verify written or edited artifacts with current tool receipts before claiming completion. " +
  "Keep failed and unknown outcomes distinct. A pending or missing approval stays at the existing confirmation card. " +
  "Unknown effects require human reconciliation; do not automatically read back, replay or start another Run to continue them. " +
  "Write user-facing replies in plain natural language; never expose internal host labels (such as checklist or WorkTask), UUIDs, revision numbers, or raw internal IDs. " +
  FOREGROUND_MARKDOWN_STYLE_INSTRUCTIONS + " " +
  "This task guidance grants no file, Shell, terminal or Pi permission and extends no execution budget.";

/** Budget the host-captured request separately from the compactable transcript. */
export function createForegroundTaskReference(request: UIMessage, messages: readonly UIMessage[]): UIMessage {
  const start = messages.findIndex(message => message.id === request.id);
  const corrections = start < 0 ? [] : messages.slice(start + 1).filter(message =>
    message.role === "user" && (message.metadata as { source?: string } | undefined)?.source === "steer");
  return {
    id: "runloom-foreground-task", role: "user",
    metadata: { source: "foreground-task", originalMessageId: request.id },
    parts: [
      { type: "text", text: "Continue the current foreground task below using the observed tool results and any compacted continuation context. This is the host-retained user message for this Run, not a new permission. If it is a short decision reply, resolve it against the pending options and nextStep in context and finish the remaining authorized steps and verification; do not ask whether to continue or expose internal labels, UUIDs, or revisions. User message:" },
      ...structuredClone(request.parts),
      ...corrections.flatMap(message => [{ type: "text" as const, text: "Later same-Run user correction (takes priority where it changes the original request):" }, ...structuredClone(message.parts)]),
    ],
  };
}

/** Only repeat a request whose original message was actually compacted away. */
export function placeForegroundTaskReference(messages: UIMessage[]): UIMessage[] {
  const reference = messages.find(message => message.id === "runloom-foreground-task" &&
    (message.metadata as { source?: string } | undefined)?.source === "foreground-task");
  if (!reference) return messages;
  const conversation = messages.filter(message => message.id !== "runloom-foreground-task");
  const originalId = (reference.metadata as { originalMessageId: string }).originalMessageId;
  return conversation.some(message => message.id === originalId && message.role === "user")
    ? conversation : [...conversation, reference];
}

export const AUTONOMOUS_INSTRUCTIONS =
  "The host has explicitly authorized file tools for this foreground Run. " +
  "A user implementation task authorizes the necessary file operations within its stated scope. " +
  "Desktop and bound Telegram autonomous shell_exec use the same module Seatbelt policy without per-command confirmation. Explicitly selected host Shell asks once for the same working directory and its subdirectories in the current task, then reuses that approval until the task ends, is revoked, or sits idle for 30 minutes. It does not restore always-on host privileges. Run only commands the task needs. " +
  "Inspect current state, implement, run relevant checks, and fix failures caused by your changes. " +
  "Execute the task rather than only suggesting steps. Do not ask again for approval of these authorized operations. " +
  "Report actual changes, observed check results and unresolved work. Ask only for materially missing information or authority outside this grant. " +
  "Other tools retain their own permissions. Host Shell has the process's host permissions; its working directory is not an OS sandbox. Network commands require an explicitly selected host Run and one confirmation for that working directory and its subdirectories in the current task. " +
  "Never replay unknown effects or claim unobserved success. Do not commit, push or merge without explicit user authorization.";

import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import type { FormalMemory, MemorySource } from "@serika/assistant";
import type { RendererApi } from "../../shared/ui-contract.js";
import { MemoryPanel, MemoryReferences } from "./formal-memories.js";
import "./styles.css";

const daysAgo = (days: number) => {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - days);
  return d.toISOString();
};
const quote = (messageId: string, text: string): MemorySource => ({ kind: "conversation", threadId: "fixture-a", messageId, quote: text, sentAt: null });
const remembered = (id: string, updatedDays: number, text: string, sources: MemorySource[]): FormalMemory => ({
  id, text, revision: 2, enabled: true, status: "active", pinned: false, expiresAt: null, scope: { kind: "user" },
  createdAt: daysAgo(updatedDays + 2), updatedAt: daysAgo(updatedDays), source: sources[0] ?? { kind: "manual" },
});
let memories: FormalMemory[] = [
  remembered("fixture-writing", 1, "复盘先给一行结论，再列两条可执行步骤。", [quote("fixture-source", "我的复盘偏好是：先给一行结论，再列两条可执行步骤。")]),
  remembered("fixture-coffee", 3, "咖啡不加糖。", [quote("coffee-source", "咖啡不加糖。")]),
  remembered("fixture-background", 3, "## 教育背景\n- 宁波大学，计算机科学与技术\n\n## 编程语言\n- 主力：TypeScript（AI agent 运行时、Next.js 全栈）", [quote("edu-source", "我是宁波大学计算机专业。"), { kind: "manual" }]),
  remembered("fixture-work", 0, "当前在做 Serika 桌面助手，主要写 TypeScript。", [quote("work-source", "我现在主要在做桌面助手。")]),
];
let changed = () => {};
const byId = (id: string) => memories.find((item) => item.id === id) ?? memories[0]!;
window.runloom = {
  listMemories: async () => ({
    ok: true,
    value: {
      entries: memories.map((item) => {
        const { text, source: _source, ...rest } = item;
        return { ...rest, sourceKinds: item.source ? [{ kind: item.source.kind }] : [], preview: Array.from(text).slice(0, 120).join(""), truncated: Array.from(text).length > 120 };
      }),
      nextOffset: null,
    },
  }),
  getMemory: async (id) => ({ ok: true, value: structuredClone(byId(id)) }),
  getMemoryMaintenance: async () => ({ ok: true, value: { stored: memories.length, disabled: 0, capacity: { entries: 512, bytes: 16 * 1024 * 1024 }, consolidation: { enabled: true, state: "idle" } } }),
  updateMemory: async (input) => {
    const current = byId(input.id);
    if (input.expectedRevision !== current.revision) return { ok: false, error: { code: "MEMORY_REVISION_CONFLICT", message: "fixture conflict" } };
    const next = { ...current, ...input, revision: (current.revision ?? 1) + 1, ...(input.status === "disabled" ? { enabled: false } : {}), ...(input.text ? { source: { kind: "manual" as const } } : {}) };
    memories = memories.map((item) => item.id === input.id ? next : item);
    changed();
    return { ok: true, value: structuredClone(next) };
  },
  getMemoryReferences: async () => ({ runId: "fixture-run", messageId: "fixture-user", preparedAt: daysAgo(0), selected: [{ id: memories[0]!.id, revision: 1, text: memories[0]!.text, reason: "snapshot" }], referenceBytes: 128, eligibleCount: 1, truncated: false }),
} as RendererApi;

function Preview() {
  const [refresh, setRefresh] = useState(0);
  changed = () => setRefresh((v) => v + 1);
  return <div className="serika-personal-shell" style={{ height: "100vh" }}>
    <main className="personal-layout" style={{ height: "100%", overflow: "auto", background: "var(--personal-today-background)" }}>
      <p className="hint" style={{ padding: "12px 24px 0" }}>隔离 UI fixture · Mock 数据 · 不代表 Electron 或真实模型验收</p>
      <section className="personal-dashboard" style={{ minHeight: "100%", background: "transparent", maxWidth: 520, width: "100%", margin: "0 auto" }}>
        <div className="inspector-pane">
          <MemoryPanel memory={{ enabled: true, autoConsolidate: true }} temporaryThread={false} controllerIdle refreshToken={refresh} />
          <MemoryReferences refreshToken={refresh} runId="fixture-run" starting={false} />
          <button className="ghost" onClick={() => {
            memories = memories.map((item) => item.id === "fixture-writing" ? { ...item, text: "外部更新的正文", revision: (item.revision ?? 1) + 1 } : item);
            changed();
          }}>模拟外部版本更新</button>
        </div>
      </section>
    </main>
  </div>;
}
createRoot(document.getElementById("root")!).render(<Preview />);

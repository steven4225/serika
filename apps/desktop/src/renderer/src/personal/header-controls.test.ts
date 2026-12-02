import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppInfo, ThreadSummary } from "../../../shared/ui-contract.js";
import { clipboardImageFiles, mergeChatAttachments, type ChatAttachment } from "../chat-attachments.js";
import { filterQuickThreads, WorkspaceContextStrip } from "./header-controls.js";

const threads: ThreadSummary[] = [
  { threadId: "t1", transcriptDirectory: "/tmp/t1", title: "重构任务状态", messageCount: 4, preview: "继续推进" },
  { threadId: "t2", transcriptDirectory: "/tmp/t2", title: "东京行程", messageCount: 2, preview: "新宿酒店" },
  { threadId: "t3", transcriptDirectory: "/tmp/t3", title: "新对话", messageCount: 0, emptyVerified: true },
];

it("filterQuickThreads filters by title or draft while hiding unrelated empty threads", () => {
  const all = filterQuickThreads({ threads, currentThreadId: "t1", drafts: new Map(), query: "" });
  assert.deepEqual(all.map(item => item.threadId), ["t1", "t2"]);

  const matched = filterQuickThreads({ threads, currentThreadId: "t1", drafts: new Map([["t3", "补充部署脚本"]]), query: "部署" });
  assert.deepEqual(matched.map(item => item.threadId), ["t3"]);
});

it("WorkspaceContextStrip renders active project name and autonomy state", () => {
  const info = {
    project: { id: "p1", name: "serika-v2", directory: "/workspace/serika-v2", createdAt: "", updatedAt: "" },
    autonomy: { enabled: true, directory: "/workspace/serika-v2" },
  } as unknown as AppInfo;
  const html = renderToStaticMarkup(createElement(WorkspaceContextStrip, { info, onOpenProject: () => {}, onOpenAutonomy: () => {} }));
  assert.match(html, /项目 · serika-v2/);
  assert.match(html, /自主沙箱/);
});

it("mergeChatAttachments enforces the 4-file limit and clipboardImageFiles names pasted screenshots", () => {
  const sample: ChatAttachment = { name: "a.txt", mediaType: "text/plain", data: "YQ==" };
  assert.equal(mergeChatAttachments([sample, sample], [sample]).ok, true);
  assert.equal(mergeChatAttachments([sample, sample, sample], [sample, sample]).ok, false);

  const rawFile = new File([new Uint8Array([137, 80, 78, 71])], "image", { type: "image/png" });
  const fakeClipboard = {
    items: [
      { kind: "string", type: "text/plain", getAsFile: () => null },
      { kind: "file", type: "image/png", getAsFile: () => rawFile },
    ],
  } as unknown as DataTransfer;
  const extracted = clipboardImageFiles(fakeClipboard, () => Date.UTC(2026, 11, 2, 8, 30, 0));
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0]!.name, "pasted-2026-12-02T08-30-00-1.png");
});

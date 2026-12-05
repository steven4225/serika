import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppInfo, ThreadSummary } from "../../../shared/ui-contract.js";
import { clipboardImageFiles, mergeChatAttachments, readAttachment, readAttachmentFiles, type ChatAttachment } from "../chat-attachments.js";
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

const VALID_PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const VALID_JPG_BYTES = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);

it("readAttachment accepts valid PNG, JPG, and UTF-8 text files and encodes exact payload bytes", async () => {
  const png = await readAttachment(new File([VALID_PNG_BYTES], "screen.png", { type: "image/png" }));
  assert.deepEqual(png, { name: "screen.png", mediaType: "image/png", data: Buffer.from(VALID_PNG_BYTES).toString("base64") });

  const jpg = await readAttachment(new File([VALID_JPG_BYTES], "photo.JPEG", { type: "image/jpeg" }));
  assert.deepEqual(jpg, { name: "photo.JPEG", mediaType: "image/jpeg", data: Buffer.from(VALID_JPG_BYTES).toString("base64") });

  const mdBytes = new TextEncoder().encode("# 标题\n正文内容");
  const md = await readAttachment(new File([mdBytes], "notes.md", { type: "text/markdown" }));
  assert.deepEqual(md, { name: "notes.md", mediaType: "text/markdown", data: Buffer.from(mdBytes).toString("base64") });

  const dotTxtBytes = new TextEncoder().encode("dotfile text");
  const dotTxt = await readAttachment(new File([dotTxtBytes], ".txt", { type: "text/plain" }));
  assert.deepEqual(dotTxt, { name: ".txt", mediaType: "text/plain", data: Buffer.from(dotTxtBytes).toString("base64") });
});

it("readAttachment rejects corrupted PNG/JPG magic bytes and 0-byte files", async () => {
  await assert.rejects(
    readAttachment(new File([new Uint8Array([137, 80, 78, 71])], "truncated.png")),
    { message: "PNG 图片已损坏，请重新选择" },
  );
  await assert.rejects(
    readAttachment(new File(["not a real png image"], "fake.png")),
    { message: "PNG 图片已损坏，请重新选择" },
  );
  await assert.rejects(
    readAttachment(new File([new Uint8Array([255, 216])], "truncated.jpg")),
    { message: "JPG 图片已损坏，请重新选择" },
  );
  await assert.rejects(
    readAttachment(new File([VALID_PNG_BYTES], "mislabelled.jpeg")),
    { message: "JPG 图片已损坏，请重新选择" },
  );

  for (const emptyName of ["empty.png", "empty.jpg", "empty.txt", "empty.md"]) {
    await assert.rejects(
      readAttachment(new File([], emptyName)),
      { message: "附件为空或过大：图片最多 5 MiB，文本最多 128 KiB" },
    );
  }
});

it("readAttachment enforces 5 MiB image and 128 KiB text bounds and total 10 MiB batch budget", async () => {
  const overImage = new Uint8Array(5 * 1024 * 1024 + 1);
  overImage.set(VALID_PNG_BYTES, 0);
  await assert.rejects(
    readAttachment(new File([overImage], "huge.png")),
    { message: "附件为空或过大：图片最多 5 MiB，文本最多 128 KiB" },
  );

  const overText = new Uint8Array(128 * 1024 + 1).fill(0x61);
  await assert.rejects(
    readAttachment(new File([overText], "huge.txt")),
    { message: "附件为空或过大：图片最多 5 MiB，文本最多 128 KiB" },
  );

  const exactText = new Uint8Array(128 * 1024).fill(0x61);
  const okText = await readAttachment(new File([exactText], "exact.txt"));
  assert.equal(okText.mediaType, "text/plain");
  assert.equal(Buffer.from(okText.data, "base64").length, 128 * 1024);

  const fourMib = new Uint8Array(4 * 1024 * 1024);
  fourMib.set(VALID_PNG_BYTES, 0);
  await assert.rejects(
    readAttachmentFiles([new File([fourMib], "1.png"), new File([fourMib], "2.png"), new File([fourMib], "3.png")]),
    { message: "每条最多 4 个附件，总大小不超过 10 MiB" },
  );

  const largeEncoded: ChatAttachment = { name: "big.png", mediaType: "image/png", data: "A".repeat(Math.ceil((4 * 1024 * 1024) / 3) * 4) };
  assert.deepEqual(
    mergeChatAttachments([largeEncoded, largeEncoded], [largeEncoded]),
    { ok: false, message: "每条最多 4 个附件，总大小不超过 10 MiB" },
  );
});

it("readAttachment rejects NUL bytes and invalid UTF-8 sequences in text files", async () => {
  for (const name of ["binary.txt", "binary.md"]) {
    await assert.rejects(
      readAttachment(new File([new Uint8Array([0x68, 0x69, 0x00, 0x21])], name)),
      { message: "文本文件含有二进制内容，请选择 UTF-8 文本" },
    );
    await assert.rejects(
      readAttachment(new File([new Uint8Array([0xff, 0xfe, 0x61])], name)),
      { message: "文本文件需使用 UTF-8 编码" },
    );
    await assert.rejects(
      readAttachment(new File([new Uint8Array([0xe4, 0xb8])], name)),
      { message: "文本文件需使用 UTF-8 编码" },
    );
  }
});

it("readAttachment rejects illegal extensions and filenames with path or control characters", async () => {
  for (const badExt of ["vector.svg", "payload.exe", "doc.pdf", "png", "txt", "note.txt."]) {
    await assert.rejects(
      readAttachment(new File([VALID_PNG_BYTES], badExt)),
      { message: "请选择 PNG、JPG、TXT 或 MD 文件" },
    );
  }

  for (const badName of ["../secret.txt", "sub/file.png", "sub\\file.md", "bad\x00name.txt", "line\nbreak.txt", `${"a".repeat(252)}.txt`, "   "]) {
    await assert.rejects(
      readAttachment(new File([VALID_PNG_BYTES], badName)),
      { message: "附件文件名无效，不能包含路径或控制字符" },
    );
  }
});

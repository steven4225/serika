import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { AgentError } from "@serika/core";
import { createEditFileTool, EDIT_FILE_MAX_BYTES, editFileInWorkspace } from "./edit-file.js";
import { createListDirectoryTool, LIST_DIRECTORY_MAX_ENTRIES, listDirectoryFromWorkspace } from "./list-directory.js";
import { createReadFileTool, READ_FILE_MAX_BYTES, readFileFromWorkspace } from "./read-file.js";
import { createSearchFilesTool, searchFilesInWorkspace } from "./search-files.js";
import { createTestDirectoryAccess } from "./testing.js";
import { createWriteFileTool, WRITE_FILE_MAX_BYTES, writeFileToWorkspace } from "./write-file.js";

const tempDirs: string[] = [];
afterEach(async () => { await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
async function workspace(prefix = "serika-ft-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const errCode = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? undefined : r.error?.code);

describe("read_file & list_directory", () => {
  it("reads UTF-8/BOM/empty/64KiB files, rejects oversize/binary/NUL/symlinks/prefix-sibling escapes, and aborts", async () => {
    const dir = await workspace();
    const sib = `${dir}-sib`;
    await mkdir(sib); tempDirs.push(sib);
    await writeFile(join(sib, "secret.txt"), "secret");
    await mkdir(join(dir, "docs"));
    await writeFile(join(dir, "bom.md"), "\ufeff标题\n");
    await writeFile(join(dir, "docs/README.md"), "标题\nhello 🌍\n");
    await writeFile(join(dir, "empty.txt"), "");
    await writeFile(join(dir, "exact.txt"), Buffer.alloc(READ_FILE_MAX_BYTES, 0x61));
    await writeFile(join(dir, "large.txt"), Buffer.alloc(READ_FILE_MAX_BYTES + 1, 0x61));
    await writeFile(join(dir, "bad.bin"), Buffer.from([0xc3, 0x28]));
    await writeFile(join(dir, "nul.txt"), Buffer.from("a\0b"));
    await symlink(join(dir, "docs/README.md"), join(dir, "file-link"));
    await symlink(join(dir, "docs"), join(dir, "dir-link"));
    await symlink(join(dir, "missing.txt"), join(dir, "dangling-link"));

    assert.deepEqual(await readFileFromWorkspace(dir, "bom.md"), { ok: true, path: "bom.md", content: "\ufeff标题\n", bytes: Buffer.byteLength("\ufeff标题\n") });
    assert.equal((await readFileFromWorkspace(dir, "./docs/../docs/README.md")).ok, true);
    assert.deepEqual(await readFileFromWorkspace(dir, "empty.txt"), { ok: true, path: "empty.txt", content: "", bytes: 0 });
    assert.equal((await readFileFromWorkspace(dir, "exact.txt")).ok, true);
    assert.equal(errCode(await readFileFromWorkspace(dir, "large.txt")), "FILE_TOO_LARGE");
    assert.equal(errCode(await readFileFromWorkspace(dir, "bad.bin")), "NOT_TEXT");
    assert.equal(errCode(await readFileFromWorkspace(dir, "nul.txt")), "NOT_TEXT");
    assert.equal(errCode(await readFileFromWorkspace(dir, "")), "INVALID_PATH");
    assert.equal(errCode(await readFileFromWorkspace(dir, "a\0b")), "INVALID_PATH");
    assert.equal(errCode(await readFileFromWorkspace(dir, resolve(dir, "bom.md"))), "INVALID_PATH");
    assert.equal(errCode(await readFileFromWorkspace(dir, `../${sib.slice(sib.lastIndexOf("/") + 1)}/secret.txt`)), "PATH_OUTSIDE_WORKSPACE");
    assert.equal(errCode(await readFileFromWorkspace(dir, "missing.txt")), "FILE_NOT_FOUND");
    assert.equal(errCode(await readFileFromWorkspace(dir, "docs")), "NOT_REGULAR_FILE");
    assert.equal(errCode(await readFileFromWorkspace(dir, "file-link")), "SYMLINK_NOT_ALLOWED");
    assert.equal(errCode(await readFileFromWorkspace(dir, "dir-link/README.md")), "SYMLINK_NOT_ALLOWED");
    assert.equal(errCode(await readFileFromWorkspace(dir, "dangling-link")), "SYMLINK_NOT_ALLOWED");
    const ac = new AbortController(); const reason = new Error("stop"); ac.abort(reason);
    await assert.rejects(readFileFromWorkspace(dir, "bom.md", ac.signal), reason);
    assert.deepEqual(await createReadFileTool(createTestDirectoryAccess(dir)).execute!({ path: "empty.txt" }, { toolCallId: "r", messages: [], context: {} }), { ok: true, path: "empty.txt", content: "", bytes: 0 });
  });

  it("lists sorted entries including hidden/node_modules, caps at max entries, and rejects escapes/symlinks", async () => {
    const dir = await workspace();
    await mkdir(join(dir, "nested")); await mkdir(join(dir, "node_modules"));
    await writeFile(join(dir, ".hidden"), "h"); await writeFile(join(dir, "file.txt"), "c");
    await symlink(join(dir, "file.txt"), join(dir, "file-link"));
    await symlink(join(dir, "nested"), join(dir, "dir-link"));
    assert.deepEqual(await listDirectoryFromWorkspace(dir), {
      ok: true, path: ".", truncated: false,
      entries: [
        { name: ".hidden", type: "file" }, { name: "dir-link", type: "symlink" },
        { name: "file-link", type: "symlink" }, { name: "file.txt", type: "file" },
        { name: "nested", type: "directory" }, { name: "node_modules", type: "directory" },
      ],
    });
    assert.equal(errCode(await listDirectoryFromWorkspace(dir, "dir-link")), "SYMLINK_NOT_ALLOWED");
    assert.equal(errCode(await listDirectoryFromWorkspace(dir, "file.txt")), "NOT_DIRECTORY");
    assert.equal(errCode(await listDirectoryFromWorkspace(dir, "../outside")), "PATH_OUTSIDE_WORKSPACE");
    assert.equal(errCode(await listDirectoryFromWorkspace(dir, resolve(dir, "nested"))), "INVALID_PATH");
    const ac = new AbortController(); ac.abort(new Error("stop"));
    await assert.rejects(listDirectoryFromWorkspace(dir, ".", ac.signal), /stop/);

    const capDir = await workspace();
    await Promise.all(Array.from({ length: LIST_DIRECTORY_MAX_ENTRIES + 1 }, (_, i) => writeFile(join(capDir, `i-${String(i).padStart(3, "0")}.txt`), "x")));
    const capped = await listDirectoryFromWorkspace(capDir);
    assert.ok(capped.ok && capped.entries.length === LIST_DIRECTORY_MAX_ENTRIES && capped.truncated);
    assert.deepEqual(await createListDirectoryTool(createTestDirectoryAccess(dir)).execute!({ path: "./nested/../nested" }, { toolCallId: "l", messages: [], context: {} }), { ok: true, path: "nested", entries: [], truncated: false });
  });
});

describe("write_file & edit_file", () => {
  for (const cleanupFails of [false, true]) {
    it(`maps partial write with cleanup ${cleanupFails ? "failure to TOOL_OUTCOME_UNKNOWN" : "success to WRITE_FAILED"}`, async (t) => {
      const dir = await workspace(); const target = join(dir, "partial.txt");
      const origOpen = fs.promises.open, origUnlink = fs.promises.unlink;
      t.mock.method(fs.promises, "open", async (...args: Parameters<typeof origOpen>) => {
        const h = await origOpen(...args);
        if (args[0] === target) {
          const w = h.writeFile.bind(h);
          t.mock.method(h, "writeFile", async () => { await w("p"); throw Object.assign(new Error("full"), { code: "ENOSPC" }); });
        }
        return h;
      });
      t.mock.method(fs.promises, "unlink", async (...args: Parameters<typeof origUnlink>) => {
        if (cleanupFails && args[0] === target) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return origUnlink(...args);
      });
      syncBuiltinESMExports();
      try {
        if (cleanupFails) {
          await assert.rejects(writeFileToWorkspace(dir, "partial.txt", "payload"), (e: unknown) => e instanceof AgentError && e.data.code === "TOOL_OUTCOME_UNKNOWN");
          assert.equal(await readFile(target, "utf8"), "p");
        } else {
          assert.equal(errCode(await writeFileToWorkspace(dir, "partial.txt", "payload")), "WRITE_FAILED");
          await assert.rejects(readFile(target), { code: "ENOENT" });
        }
      } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    });
  }

  it("writes new files without overwriting, enforces parent/symlink/text/size limits, and exposes tool contract", async () => {
    const dir = await workspace();
    await writeFile(join(dir, "exists.txt"), "orig");
    await mkdir(join(dir, "folder"));
    await symlink(join(dir, "folder"), join(dir, "link"));
    assert.deepEqual(await writeFileToWorkspace(dir, "./docs.txt", "标题\n"), { ok: true, path: "docs.txt", bytes: Buffer.byteLength("标题\n"), sha256: sha("标题\n") });
    assert.equal(errCode(await writeFileToWorkspace(dir, "exists.txt", "new")), "FILE_EXISTS");
    assert.equal(await readFile(join(dir, "exists.txt"), "utf8"), "orig");
    assert.equal(errCode(await writeFileToWorkspace(dir, "folder", "new")), "NOT_REGULAR_FILE");
    assert.equal(errCode(await writeFileToWorkspace(dir, "missing/a.txt", "x")), "PARENT_NOT_FOUND");
    assert.equal(errCode(await writeFileToWorkspace(dir, "exists.txt/a.txt", "x")), "NOT_DIRECTORY");
    assert.equal(errCode(await writeFileToWorkspace(dir, "link/a.txt", "x")), "SYMLINK_NOT_ALLOWED");
    assert.equal(errCode(await writeFileToWorkspace(dir, "../out.txt", "x")), "PATH_OUTSIDE_WORKSPACE");
    assert.equal(errCode(await writeFileToWorkspace(dir, "nul.txt", "a\0b")), "NOT_TEXT");
    assert.equal(errCode(await writeFileToWorkspace(dir, "sur.txt", "\ud800")), "NOT_TEXT");
    assert.equal(errCode(await writeFileToWorkspace(dir, "big.txt", "a".repeat(WRITE_FILE_MAX_BYTES + 1))), "FILE_TOO_LARGE");
    const ac = new AbortController(); ac.abort(new Error("stop"));
    await assert.rejects(writeFileToWorkspace(dir, "abort.txt", "x", ac.signal), /stop/);
    await assert.rejects(readFile(join(dir, "abort.txt")), { code: "ENOENT" });
    assert.deepEqual(await createWriteFileTool(createTestDirectoryAccess(dir)).execute!({ path: "t.txt", content: "hi" }, { toolCallId: "w", messages: [], context: {} }), { ok: true, path: "t.txt", bytes: 2, sha256: sha("hi") });
  });

  it("edits uniquely preserving BOM/CRLF/mode, enforces limits, and leaves no temp file on abort", async () => {
    const dir = await workspace();
    await writeFile(join(dir, "bom.txt"), "\ufeffhead\r\nval=old\r\n");
    const res = await editFileInWorkspace(dir, { path: "bom.txt", oldText: "val=old", newText: "val=new" });
    const exp = Buffer.from("\ufeffhead\r\nval=new\r\n");
    assert.deepEqual(res, { ok: true, path: "bom.txt", bytes: exp.length, sha256: sha(exp) });
    assert.deepEqual(await readFile(join(dir, "bom.txt")), exp);

    await writeFile(join(dir, "aaa.txt"), "aaa");
    assert.equal(errCode(await editFileInWorkspace(dir, { path: "aaa.txt", oldText: "", newText: "x" })), "INVALID_OLD_TEXT");
    assert.equal(errCode(await editFileInWorkspace(dir, { path: "aaa.txt", oldText: "b", newText: "x" })), "TEXT_NOT_FOUND");
    assert.equal(errCode(await editFileInWorkspace(dir, { path: "aaa.txt", oldText: "aa", newText: "x" })), "AMBIGUOUS_MATCH");
    assert.equal(errCode(await editFileInWorkspace(dir, { path: "aaa.txt", oldText: "aaa", newText: "x".repeat(EDIT_FILE_MAX_BYTES + 1) })), "FILE_TOO_LARGE");
    assert.equal(errCode(await editFileInWorkspace(dir, { path: "aaa.txt", oldText: "aaa", newText: "\0" })), "NOT_TEXT");
    assert.equal(errCode(await editFileInWorkspace(dir, { path: "../out.txt", oldText: "a", newText: "b" })), "PATH_OUTSIDE_WORKSPACE");

    const modePath = join(dir, "mode.txt");
    await writeFile(modePath, "before"); await chmod(modePath, 0o640);
    const before = (await stat(modePath)).mode & 0o7777;
    assert.equal((await editFileInWorkspace(dir, { path: "mode.txt", oldText: "before", newText: "after" })).ok, true);
    assert.equal((await stat(modePath)).mode & 0o7777, before);

    const abortDir = await workspace(); await writeFile(join(abortDir, "t.txt"), "before");
    const ac = new AbortController(); ac.abort(new Error("cancelled"));
    await assert.rejects(editFileInWorkspace(abortDir, { path: "t.txt", oldText: "before", newText: "after" }, ac.signal), /cancelled/);
    assert.deepEqual(await readdir(abortDir), ["t.txt"]);
    assert.deepEqual(await createEditFileTool(createTestDirectoryAccess(dir)).execute!({ path: "mode.txt", oldText: "after", newText: "end" }, { toolCallId: "e", messages: [], context: {} }), { ok: true, path: "mode.txt", bytes: 3, sha256: sha("end") });
  });
});

describe("search_files", () => {
  it("searches case-sensitive literals in sorted order, skips excluded/binary/oversize, and enforces budgets", async () => {
    const dir = await workspace();
    await mkdir(join(dir, "a-dir")); await mkdir(join(dir, ".hidden")); await mkdir(join(dir, "node_modules"));
    await writeFile(join(dir, "b.txt"), "needle\nneedle needle\n");
    await writeFile(join(dir, "a-dir/a.txt"), "x\r\nneedle\r\n");
    await writeFile(join(dir, "a-dir/z.txt"), "Needle\n");
    await writeFile(join(dir, ".hidden/s.txt"), "needle");
    await writeFile(join(dir, "node_modules/d.txt"), "needle");
    await writeFile(join(dir, "large.txt"), Buffer.alloc(READ_FILE_MAX_BYTES + 1, 0x61));
    await writeFile(join(dir, "bad.txt"), Buffer.from([0xc3, 0x28]));
    await writeFile(join(dir, "nul.txt"), Buffer.from("needle\0"));
    await symlink(join(dir, "b.txt"), join(dir, "link"));

    assert.deepEqual(await searchFilesInWorkspace(dir, "needle"), {
      ok: true, truncated: false, skippedOversize: 1,
      matches: [
        { path: "a-dir/a.txt", line: 2, text: "needle" },
        { path: "b.txt", line: 1, text: "needle" },
        { path: "b.txt", line: 2, text: "needle needle" },
      ],
    });
    assert.equal(errCode(await searchFilesInWorkspace(dir, "")), "INVALID_QUERY");
    assert.equal(errCode(await searchFilesInWorkspace(dir, "a\nb")), "INVALID_QUERY");
    assert.equal(errCode(await searchFilesInWorkspace(dir, "needle", ".hidden")), "INVALID_PATH");
    assert.equal(errCode(await searchFilesInWorkspace(dir, "needle", "node_modules")), "INVALID_PATH");
    assert.equal(errCode(await searchFilesInWorkspace(dir, "needle", "link")), "SYMLINK_NOT_ALLOWED");
    assert.equal(errCode(await searchFilesInWorkspace(dir, "needle", "../out")), "PATH_OUTSIDE_WORKSPACE");

    const ac = new AbortController(); ac.abort(new Error("stop"));
    await assert.rejects(searchFilesInWorkspace(dir, "needle", ".", ac.signal), /stop/);

    const envDir = await workspace();
    await writeFile(join(envDir, "one.txt"), `needle ${"x".repeat(40_000)}`);
    await writeFile(join(envDir, "two.txt"), `needle ${"x".repeat(40_000)}`);
    const bounded = await searchFilesInWorkspace(envDir, "needle");
    assert.ok(bounded.ok && bounded.truncated && Buffer.byteLength(JSON.stringify(bounded), "utf8") <= READ_FILE_MAX_BYTES);

    const exactDir = await workspace();
    await writeFile(join(exactDir, "one.txt"), `needle${"x".repeat(READ_FILE_MAX_BYTES - 10)}`);
    const drop = await searchFilesInWorkspace(exactDir, "needle");
    assert.deepEqual(drop, { ok: true, matches: [], truncated: true, skippedOversize: 0 });
    assert.deepEqual(await createSearchFilesTool(createTestDirectoryAccess(dir)).execute!({ query: "Needle" }, { toolCallId: "s", messages: [], context: {} }), { ok: true, matches: [{ path: "a-dir/z.txt", line: 1, text: "Needle" }], truncated: false, skippedOversize: 1 });
  });
});

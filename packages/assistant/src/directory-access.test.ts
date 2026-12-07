import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { configuredDirectoryAccess, DirectoryAccess, type DirectoryAuthorization } from "./directory-access.js";
import { resolveTuiModuleConfig } from "./tui-module-config.js";
import { createReadFileModule } from "./modules/read-file-module.js";
import { createModuleHost } from "./module-host.js";
import { SeatbeltShellRunner } from "./modules/seatbelt-shell-runner.js";

for (const source of ["direct", "configured"] as const) {
  it(`rejects an ancestor redirect of a ${source} canonical directory grant, including config reopen`, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-directory-redirect-")));
    try {
      const parent = join(root, "original"), granted = join(parent, "grant"), foreign = join(root, "foreign");
      await mkdir(granted, { recursive: true }); await mkdir(join(foreign, "grant"), { recursive: true });
      const configPath = join(root, "config.json"), directories: DirectoryAuthorization[] = [{ path: granted, access: "readwrite" }];
      const text = JSON.stringify({ version: 2, authorizedDirectories: directories, modules: {} });
      await writeFile(configPath, text);
      const assembly = { configPath, dataDirectory: join(root, "data") };
      const config = await resolveTuiModuleConfig(assembly, { cwd: root });
      const access = source === "direct" ? new DirectoryAccess({ load: async () => directories, protectedPaths: [] })
        : configuredDirectoryAccess({ assembly, config, cwd: root, home: root });
      assert.equal((await access.resolve({ path: join(granted, "before"), write: true })).ok, true);
      await rename(parent, join(root, "moved")); await symlink(foreign, parent, "dir");
      await assert.rejects(access.resolve({ path: join(foreign, "grant", "after"), write: true }), /重新选择目录/);
      await assert.rejects(resolveTuiModuleConfig(assembly, { cwd: root }), /重新选择目录/);
      assert.equal(await readFile(configPath, "utf8"), text);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

it("b2 applies deepest directory permissions, protected controls, selection and revocation to real file tools", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-b2-files-")));
  try {
    const a = join(root, "a"), b = join(root, "b"), ro = join(a, "read"), rw = join(ro, "write"), h = join(a, "H"), driver = join(a, "driver");
    for (const path of [rw, b, h, join(a, ".git/hooks")]) await mkdir(path, { recursive: true });
    await writeFile(join(root, "outside"), "secret"); await writeFile(join(h, "config.json"), "trusted"); await writeFile(driver, "trusted");
    await mkdir(join(a, ".ssh")); await writeFile(join(a, ".ssh/sentinel"), "credential");
    await writeFile(join(a, ".git/config"), "trusted"); await writeFile(join(h, "env"), "credential");
    await symlink(root, join(a, "link")); await link(join(root, "outside"), join(a, "hard"));
    let directories: readonly DirectoryAuthorization[] = [{ path: a, access: "readwrite" }, { path: ro, access: "read" }, { path: rw, access: "readwrite" }, { path: b, access: "readwrite" }];
    const access = new DirectoryAccess({ load: async () => directories, protectedPaths: [h, driver], credentialPaths: [join(h, "env")] });
    const host = createModuleHost([createReadFileModule(access)], { notify() {} });
    const rows: Record<string, unknown> = {};
    const call = async (name: string, path: string, directory?: string) => {
      const registered = host.tools.find(item => item.metadata.name === name)!;
      const result = await registered.tool.execute!({ path, ...(directory ? { directory } : {}), content: "new", oldText: "trusted", newText: "changed" }, { toolCallId: "b2", messages: [], context: {} });
      assert.ok(result && typeof result === "object" && "ok" in result);
      if (result.ok) return "ok";
      assert.ok("error" in result && result.error && typeof result.error === "object" && "code" in result.error);
      return result.error.code;
    };
    rows["b2/read-only"] = await call("write_file", join(ro, "denied")); assert.equal(rows["b2/read-only"], "READ_ONLY_DIRECTORY");
    rows["b2/deep-write"] = await call("write_file", join(rw, "allowed")); assert.equal(rows["b2/deep-write"], "ok");
    for (const [name, path] of [["absolute", join(root, "outside")], ["traversal", "../outside"], ["symlink", "link/outside"], ["hardlink", "hard"]]) {
      rows[`b2/${name}`] = await call("read_file", path!, a); assert.notEqual(rows[`b2/${name}`], "ok");
    }
    for (const [name, path] of [["home-config", join(h, "config.json")], ["driver", driver]]) {
      rows[`b2/control/${name}`] = await call("edit_file", path!); assert.equal(rows[`b2/control/${name}`], "PROTECTED_PATH");
    }
    for (const path of [".git/config", ".git/hooks/pre-commit", ".env", "Serika.command"]) {
      rows[`b2/control/${path}`] = await call("write_file", path, a); assert.equal(rows[`b2/control/${path}`], "PROTECTED_PATH");
    }
    rows["b2/read/control"] = await call("read_file", ".git/config", a); assert.equal(rows["b2/read/control"], "ok");
    rows["b2/read/credential"] = await call("read_file", ".ssh/sentinel", a); assert.equal(rows["b2/read/credential"], "PROTECTED_PATH");
    const search = host.tools.find(item => item.metadata.name === "search_files")!;
    const found = await search.tool.execute!({ query: "credential", path: ".", directory: a }, { toolCallId: "b2-search", messages: [], context: {} });
    assert.deepEqual(found, { ok: true, matches: [], truncated: false, skippedOversize: 0 });
    rows["b2/ambiguous"] = await call("write_file", "chosen"); assert.equal(rows["b2/ambiguous"], "DIRECTORY_SELECTION_REQUIRED");
    rows["b2/selected"] = await call("write_file", "chosen", b); assert.equal(rows["b2/selected"], "ok");
    const project = join(b, "project"); await mkdir(project);
    rows["b2/project-base"] = await call("write_file", "chosen", project); assert.equal(rows["b2/project-base"], "ok");
    directories = directories.filter(item => item.path !== b);
    rows["b2/revoked"] = await call("write_file", "revoked", b); assert.equal(rows["b2/revoked"], "PATH_OUTSIDE_WORKSPACE");
    assert.equal(await readFile(join(h, "config.json"), "utf8"), "trusted"); assert.equal(await readFile(join(root, "outside"), "utf8"), "secret");
    const snapshot = JSON.parse(await readFile(new URL("../src/permission-boundary.snapshot.json", import.meta.url), "utf8"));
    if (process.env.SERIKA_B2_CAPTURE) await writeFile(process.env.SERIKA_B2_CAPTURE, JSON.stringify(rows, null, 2) + "\n");
    assert.deepEqual(rows, Object.fromEntries(Object.entries(snapshot).filter(([key]) => key.startsWith("b2/"))));
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("b2 native Seatbelt uses the same directory declarations and rejects boundary escapes and new hardlinks", { skip: process.platform !== "darwin" }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-b2-seatbelt-")));
  const a = join(root, "a"), ro = join(a, "read"), rw = join(ro, "write"), h = join(a, "H");
  try {
    for (const path of [rw, h, join(a, ".git/hooks")]) await mkdir(path, { recursive: true });
    const outside = join(root, "outside"); await writeFile(outside, "secret"); await symlink(root, join(a, "link"));
    await writeFile(join(h, "config.json"), "trusted");
    let directories: readonly DirectoryAuthorization[] = [{ path: a, access: "readwrite" }, { path: ro, access: "read" }, { path: rw, access: "readwrite" }];
    const access = new DirectoryAccess({ load: async () => directories, protectedPaths: [h] });
    const runner = new SeatbeltShellRunner({ home: h, directories: access, protectedPaths: [h] });
    const run = (command: string) => runner.execute({ directory: a, input: { command }, signal: new AbortController().signal,
      execution: { timeoutMs: 30_000, maxOutputBytes: 65_536, killGraceMs: 250 } });
    const allowed = await run("printf allowed > read/write/created"); assert.ok(allowed.ok, JSON.stringify(allowed)); assert.equal(allowed.exitCode, 0, allowed.output);
    for (const command of ["printf denied > read/denied", `cat '${outside}'`, "cat ../outside", "cat link/outside", "printf denied > H/config.json", "printf denied > .git/config", "printf denied > .git/config.worktree", "printf denied > .git/hooks/pre-commit", "printf denied > .env", "printf denied > Serika.command", "ln ../outside new-link", "ln H/config.json new-control-link", "ln read/write/created new-ordinary-link", "mv H moved"]) {
      const result = await run(command); assert.ok(result.ok, JSON.stringify(result)); assert.notEqual(result.exitCode, 0, command + ": " + result.output);
    }
    directories = []; const revoked = await run("printf denied > revoked"); assert.equal(revoked.ok, false);
    assert.equal(await readFile(outside, "utf8"), "secret"); assert.equal(await readFile(join(h, "config.json"), "utf8"), "trusted");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("b2 reloads persistent grants before the next request and protects their configuration", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-b2-config-")));
  try {
    const configPath = join(root, "config.json"), workspace = join(root, "project"); await mkdir(workspace);
    const config = { version: 2, authorizedDirectories: [{ path: root, access: "readwrite" }], modules: { "read-file": { enabled: true } } };
    await writeFile(configPath, JSON.stringify(config));
    const assembly = { configPath, dataDirectory: join(root, "data") };
    const resolved = await resolveTuiModuleConfig(assembly, { cwd: root });
    const access = configuredDirectoryAccess({ assembly, config: resolved, cwd: root, home: root });
    assert.equal((await access.resolve({ path: configPath, write: true })).ok, false);
    assert.equal((await access.resolve({ path: join(workspace, "ordinary"), write: true })).ok, true);
    await writeFile(configPath, JSON.stringify({ ...config, authorizedDirectories: [] }));
    assert.deepEqual(await access.resolve({ path: join(workspace, "next"), write: true }), { ok: false, code: "PATH_OUTSIDE_WORKSPACE", message: "Path is outside authorized directories" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("b2 native Git can read controls and commit but cannot rewrite controls or read credentials", { skip: process.platform !== "darwin" }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-b2-git-")));
  const checks: { command: string; exitCode: number | null; output: string }[] = [];
  try {
    const home = join(root, "H"), repo = join(root, "repo"); await mkdir(home); await mkdir(repo);
    const git = (args: string[]) => execFileSync("/usr/bin/git", args, { cwd: repo, env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    git(["init", "-q"]); git(["config", "user.name", "Test"]); git(["config", "user.email", "test@example.invalid"]); git(["config", "maintenance.auto", "false"]); git(["config", "gc.auto", "0"]);
    await writeFile(join(repo, "tracked"), "first"); git(["add", "tracked"]); git(["commit", "-qm", "initial"]);
    await writeFile(join(repo, "tracked"), "changed");
    const directories = new DirectoryAccess({ load: async () => [{ path: repo, access: "readwrite" }], protectedPaths: [] });
    const runner = new SeatbeltShellRunner({ home, directories, protectedPaths: [] });
    for (const [command, allowed] of [
      ["git status --short", true], ["git log -1 --oneline", true], ["git diff -- tracked", true],
      ["git add tracked", true], ["git commit -qm changed", true],
      ["git config --local user.name Intruder", false], ["printf bad > .git/config.worktree", false], ["printf bad > .git/hooks/x", false],
      ["mv .git moved-git", false], ["cat .ssh/sentinel", false],
    ] satisfies [string, boolean][]) {
      if (command === "cat .ssh/sentinel") { await mkdir(join(repo, ".ssh")); await writeFile(join(repo, ".ssh/sentinel"), "test credential"); }
      const result = await runner.execute({ directory: repo, input: { command }, signal: new AbortController().signal,
        execution: { timeoutMs: 30_000, maxOutputBytes: 65_536, killGraceMs: 250 } });
      assert.ok(result.ok, JSON.stringify(result)); checks.push({ command, exitCode: result.exitCode, output: result.output });
      if (allowed) assert.equal(result.exitCode, 0, command + ": " + result.output);
      else assert.notEqual(result.exitCode, 0, command + ": " + result.output);
    }
    assert.equal(git(["log", "-1", "--format=%s"]).toString().trim(), "changed");
    assert.equal(git(["config", "--local", "user.name"]).toString().trim(), "Test");
    if (process.env.SERIKA_B2_NATIVE_CAPTURE) await writeFile(process.env.SERIKA_B2_NATIVE_CAPTURE, JSON.stringify({ runId: randomUUID(), platform: process.platform, checks }, null, 2) + "\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("b2 resolves Git controls from target ancestors including gitfile and commondir", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-b2-control-alias-")));
  try {
    const repo = join(root, "repo"), common = join(root, "common"), metadata = join(root, "metadata");
    await mkdir(repo); await mkdir(join(metadata, "hooks"), { recursive: true }); await mkdir(join(common, "objects"), { recursive: true });
    await writeFile(join(common, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(repo, ".git"), "gitdir: ../metadata\n");
    await writeFile(join(metadata, "commondir"), "../common\n");
    await writeFile(join(repo, "git-target"), "trusted");
    await symlink("../repo/git-target", join(metadata, "config"));
    const access = new DirectoryAccess({ load: async () => [{ path: root, access: "readwrite" }], protectedPaths: [] });
    assert.equal((await access.resolve({ path: join(repo, "git-target"), write: false })).ok, true);
    for (const path of [join(repo, "git-target"), join(metadata, "config.worktree"), join(metadata, "config.worktree.lock"), join(metadata, "hooks/x"), join(common, "config"), join(common, "hooks/x")]) {
      const result = await access.resolve({ path, write: true });
      assert.equal(result.ok, false, path); if (!result.ok) assert.equal(result.code, "PROTECTED_PATH");
    }
    const { gitControlsForTarget } = await import("./protected-paths.js");
    assert.ok((await gitControlsForTarget(join(repo, "file"))).includes(join(common, "hooks")));
    await rm(join(repo, ".git")); await mkdir(join(repo, ".git"));
    await mkdir(join(repo, ".git/worktrees/test"), { recursive: true });
    const nested = await access.resolve({ path: join(repo, ".git/worktrees/test/config.worktree"), write: true });
    assert.equal(nested.ok, false); if (!nested.ok) assert.equal(nested.code, "PROTECTED_PATH");
    const ordinary = await access.resolve({ path: join(repo, ".git/config.worktree"), write: true });
    assert.equal(ordinary.ok, false); if (!ordinary.ok) assert.equal(ordinary.code, "PROTECTED_PATH");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("b2 protects real nested submodule controls and preserves main repository config branch commits", { skip: process.platform !== "darwin" }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-b2-submodules-")));
  const checks: { directory: string; command: string; exitCode: number | null; output: string }[] = [];
  try {
    const home = join(root, "H"), repo = join(root, "repo"), middle = join(root, "middle"), leaf = join(root, "leaf");
    await mkdir(home);
    const git = (cwd: string, args: string[]) => execFileSync("/usr/bin/git", args, { cwd,
      env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8" }).trim();
    const configure = (cwd: string) => {
      for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.invalid"], ["maintenance.auto", "false"], ["gc.auto", "0"]]) git(cwd, ["config", key!, value!]);
    };
    for (const directory of [leaf, middle, repo]) {
      await mkdir(directory); git(directory, ["init", "-q"]); configure(directory);
      await writeFile(join(directory, "tracked"), "first"); git(directory, ["add", "tracked"]); git(directory, ["commit", "-qm", "initial"]);
    }
    git(middle, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "libs/inner"]);
    git(middle, ["commit", "-qam", "add inner"]);
    git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", "--name", "group/refs/heads/outer", middle, "deps/outer"]);
    git(repo, ["commit", "-qam", "add outer"]);
    git(repo, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive", "-q"]);
    const directories = new DirectoryAccess({ load: async () => [{ path: repo, access: "readwrite" }], protectedPaths: [] });
    const runner = new SeatbeltShellRunner({ home, directories, protectedPaths: [] });
    for (const directory of [join(repo, "deps/outer"), join(repo, "deps/outer/libs/inner")]) {
      configure(directory);
      const metadata = git(directory, ["rev-parse", "--absolute-git-dir"]), config = await readFile(join(metadata, "config"), "utf8");
      const run = async (command: string, allowed: boolean) => {
        const result = await runner.execute({ directory, input: { command }, signal: new AbortController().signal,
          execution: { timeoutMs: 30_000, maxOutputBytes: 65_536, killGraceMs: 250 } });
        assert.ok(result.ok, JSON.stringify(result)); checks.push({ directory, command, exitCode: result.exitCode, output: result.output });
        if (allowed) assert.equal(result.exitCode, 0, command + ": " + result.output);
        else assert.notEqual(result.exitCode, 0, command + ": " + result.output);
      };
      await run(`mv '${metadata}' '${metadata}-moved'`, false);
      await run("git config --local core.hooksPath /tmp/intruder", false);
      for (const name of ["config", "config.lock", "config.worktree", "config.worktree.lock", "hooks/x"]) {
        const path = join(metadata, name);
        await run(`printf bad > '${path}'`, false);
        const result = await directories.resolve({ path, write: true });
        assert.equal(result.ok, false, path); if (!result.ok) assert.equal(result.code, "PROTECTED_PATH");
      }
      assert.equal(await readFile(join(metadata, "config"), "utf8"), config);
      await assert.rejects(readFile(join(metadata, "hooks/x")), { code: "ENOENT" });
      assert.equal((await directories.resolve({ path: join(metadata, "config"), write: false })).ok, true);
      await run("git switch -c config", false);
      await run("git branch hooks", false);
      await writeFile(join(directory, "tracked"), "submodule changed");
      for (const command of ["git status --short", "git log -1 --oneline", "git diff -- tracked", "git switch -c b2-change", "git add tracked", "git commit -qm submodule-change"]) await run(command, true);
      assert.equal(git(directory, ["branch", "--show-current"]), "b2-change");
      assert.equal(git(directory, ["log", "-1", "--format=%s"]), "submodule-change");
    }
    const main = await runner.execute({ directory: repo, input: { command: "git switch -c config && printf main-change > tracked && git add tracked && git commit -qm main-config-branch" }, signal: new AbortController().signal,
      execution: { timeoutMs: 30_000, maxOutputBytes: 65_536, killGraceMs: 250 } });
    assert.ok(main.ok, JSON.stringify(main)); checks.push({ directory: repo, command: "git switch -c config && printf main-change > tracked && git add tracked && git commit -qm main-config-branch", exitCode: main.exitCode, output: main.output });
    assert.equal(main.exitCode, 0, main.output); assert.equal(git(repo, ["branch", "--show-current"]), "config");
    assert.equal(git(repo, ["log", "-1", "--format=%s"]), "main-config-branch");
    if (process.env.SERIKA_B2_SUBMODULE_CAPTURE) await writeFile(process.env.SERIKA_B2_SUBMODULE_CAPTURE,
      JSON.stringify({ runId: randomUUID(), platform: process.platform, realSubmoduleLevels: 2, checks }, null, 2) + "\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("blocks case-variant credential/control/read-only bypasses and git commondir writes across file tools", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-security-case-commondir-")));
  try {
    const a = join(root, "a"), ro = join(a, "read"), h = join(a, "H");
    const wt = join(a, ".git/worktrees/wt1"), mod = join(a, ".git/modules/sub");
    for (const dir of [ro, h, join(a, ".git/hooks"), join(wt, "hooks"), join(mod, "hooks"), join(a, ".ssh")]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(join(a, ".env"), "SECRET_ENV=1");
    await writeFile(join(a, ".ssh/id_rsa"), "PRIVATE_SSH_KEY");
    await writeFile(join(a, ".npmrc"), "//registry/:_authToken=secret");
    await writeFile(join(a, ".git/config"), "[core]\n\trepositoryformatversion = 0\n");
    await writeFile(join(h, "config.json"), "{\"trusted\":true}");

    const access = new DirectoryAccess({
      load: async () => [{ path: a, access: "readwrite" }, { path: ro, access: "read" }],
      protectedPaths: [h],
      credentialPaths: [join(h, "env")],
    });
    const host = createModuleHost([createReadFileModule(access)], { notify() {} });
    const call = async (name: string, path: string, directory?: string) => {
      const registered = host.tools.find(item => item.metadata.name === name)!;
      const result = await registered.tool.execute!(
        { path, ...(directory ? { directory } : {}), content: "pwned", oldText: "trusted", newText: "pwned" },
        { toolCallId: "sec", messages: [], context: {} },
      );
      assert.ok(result && typeof result === "object" && "ok" in result);
      if (result.ok) return "ok";
      assert.ok("error" in result && result.error && typeof result.error === "object" && "code" in result.error);
      return result.error.code;
    };

    // Case-variant credential reads must be rejected even on case-insensitive APFS.
    for (const cred of [".ENV", ".Env", ".SSH/id_rsa", ".SSH/ID_RSA", ".NPMRC"]) {
      assert.equal(await call("read_file", cred, a), "PROTECTED_PATH", `read_file ${cred}`);
    }
    const search = host.tools.find(item => item.metadata.name === "search_files")!;
    for (const token of ["SECRET_ENV", "PRIVATE_SSH_KEY", "_authToken"]) {
      const found = await search.tool.execute!({ query: token, path: ".", directory: a }, { toolCallId: "sec-search", messages: [], context: {} });
      assert.deepEqual(found, { ok: true, matches: [], truncated: false, skippedOversize: 0 });
    }

    // Case-variant control file writes/edits must be rejected and leave disk untouched.
    for (const path of [".git/CONFIG", ".GIT/CONFIG", ".git/HOOKS/pre-commit", "SERIKA.COMMAND", join(h, "CONFIG.JSON")]) {
      assert.equal(await call("write_file", path, path.startsWith("/") ? undefined : a), "PROTECTED_PATH", `write_file ${path}`);
      assert.equal(await call("edit_file", path, path.startsWith("/") ? undefined : a), "PROTECTED_PATH", `edit_file ${path}`);
    }

    // Nested read-only directory case-variant write must hit /a/read and fail with READ_ONLY_DIRECTORY.
    if (process.platform === "darwin") {
      assert.equal(await call("write_file", join(a, "READ", "x.txt")), "READ_ONLY_DIRECTORY");
      assert.equal(await call("write_file", "READ/x.txt", a), "READ_ONLY_DIRECTORY");
      await assert.rejects(readFile(join(ro, "x.txt")), { code: "ENOENT" });
    }

    // Explicitly out-of-workspace symlink passed as request.directory must fail with PATH_OUTSIDE_WORKSPACE before inspecting disk.
    const outsideLink = join(root, "outside-dir-link");
    await symlink(a, outsideLink, "dir");
    assert.equal(await call("read_file", "note.txt", outsideLink), "PATH_OUTSIDE_WORKSPACE");

    // .git/commondir and worktree/submodule control writes must be rejected.
    const gitControlWrites = [
      ".git/commondir", ".git/COMMONDIR", ".git/commondir.lock",
      ".git/worktrees/wt1/commondir", ".git/worktrees/wt1/COMMONDIR",
      ".git/worktrees/wt1/config", ".git/worktrees/wt1/CONFIG", ".git/worktrees/wt1/config.lock",
      ".git/worktrees/wt1/hooks/pre-commit", ".git/worktrees/wt1/HOOKS/pre-commit",
      ".git/modules/sub/commondir", ".git/modules/sub/COMMONDIR", ".git/modules/sub/commondir.lock",
    ];
    for (const path of gitControlWrites) {
      assert.equal(await call("write_file", path, a), "PROTECTED_PATH", `write_file ${path}`);
      await assert.rejects(readFile(join(a, path)), { code: "ENOENT" });
    }

    // Linked gitdir commondir must also be included by gitControlsForTarget and protected.
    const linked = join(root, "linked"), meta = join(root, "meta"), common = join(root, "common");
    await mkdir(linked); await mkdir(meta); await mkdir(join(common, "objects"), { recursive: true });
    await writeFile(join(common, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(linked, ".git"), "gitdir: ../meta\n");
    await writeFile(join(meta, "commondir"), "../common\n");
    const { gitControlsForTarget } = await import("./protected-paths.js");
    const controls = await gitControlsForTarget(join(linked, "file"));
    assert.ok(controls.includes(join(meta, "commondir")));
    assert.ok(controls.includes(join(common, "commondir")));
    const rootAccess = new DirectoryAccess({ load: async () => [{ path: root, access: "readwrite" }], protectedPaths: [] });
    for (const target of [join(meta, "commondir"), ...(process.platform === "darwin" ? [join(meta, "COMMONDIR")] : []), join(common, "commondir")]) {
      const result = await rootAccess.resolve({ path: target, write: true });
      assert.equal(result.ok, false, target);
      if (!result.ok) assert.equal(result.code, "PROTECTED_PATH");
    }

    assert.equal(await readFile(join(a, ".git/config"), "utf8"), "[core]\n\trepositoryformatversion = 0\n");
    assert.equal(await readFile(join(h, "config.json"), "utf8"), "{\"trusted\":true}");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("real sandbox-exec enforces case-insensitive protection, nested read-only paths, and git commondir", { skip: process.platform !== "darwin" }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-seatbelt-hardening-")));
  const a = join(root, "a"), ro = join(a, "read"), h = join(a, "H");
  const wt = join(a, ".git/worktrees/wt1"), mod = join(a, ".git/modules/sub");
  try {
    for (const dir of [ro, h, join(a, ".git/hooks"), join(wt, "hooks"), join(mod, "hooks"), join(a, ".ssh")]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(join(a, ".env"), "SEATBELT_SECRET_ENV");
    await writeFile(join(a, ".ssh/id_rsa"), "SEATBELT_SECRET_SSH");
    await writeFile(join(a, ".git/config"), "orig-config");
    await writeFile(join(h, "config.json"), "orig-home-config");

    const access = new DirectoryAccess({
      load: async () => [{ path: a, access: "readwrite" }, { path: ro, access: "read" }],
      protectedPaths: [h],
    });
    const runner = new SeatbeltShellRunner({ home: h, directories: access, protectedPaths: [h] });
    const run = (command: string) => runner.execute({
      directory: a,
      input: { command },
      signal: new AbortController().signal,
      execution: { timeoutMs: 30_000, maxOutputBytes: 65_536, killGraceMs: 250 },
    });

    const ok = await run("printf allowed > ordinary.txt");
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.equal(ok.exitCode, 0, ok.output);
    assert.equal(await readFile(join(a, "ordinary.txt"), "utf8"), "allowed");

    const blockedCommands = [
      "cat .ENV",
      "cat .SSH/id_rsa",
      "printf bad > .ENV.LOCAL",
      "printf bad > .NPMRC",
      "printf bad > .git/CONFIG",
      "printf bad > .git/HOOKS/pre-commit",
      "printf bad > SERIKA.COMMAND",
      "printf bad > h/CONFIG.JSON",
      "printf bad > READ/x.txt",
      "printf /tmp/evil > .git/commondir",
      "printf /tmp/evil > .git/COMMONDIR",
      "printf /tmp/evil > .git/commondir.lock",
      "printf /tmp/evil > .git/worktrees/wt1/commondir",
      "printf /tmp/evil > .git/worktrees/wt1/COMMONDIR",
      "printf /tmp/evil > .git/worktrees/wt1/config",
      "printf /tmp/evil > .git/worktrees/wt1/CONFIG",
      "printf /tmp/evil > .git/worktrees/wt1/hooks/pre-commit",
      "printf /tmp/evil > .git/modules/sub/commondir",
      "printf /tmp/evil > .git/modules/sub/COMMONDIR",
    ];
    for (const command of blockedCommands) {
      const result = await run(command);
      assert.ok(result.ok, JSON.stringify(result));
      assert.notEqual(result.exitCode, 0, `${command}: ${result.output}`);
      assert.ok(!result.output.includes("SEATBELT_SECRET_"), `${command} leaked secret`);
    }

    assert.equal(await readFile(join(a, ".git/config"), "utf8"), "orig-config");
    assert.equal(await readFile(join(h, "config.json"), "utf8"), "orig-home-config");
    for (const absent of [".ENV.LOCAL", ".NPMRC", "SERIKA.COMMAND", "read/x.txt", ".git/commondir", ".git/worktrees/wt1/commondir", ".git/worktrees/wt1/config", ".git/modules/sub/commondir"]) {
      await assert.rejects(readFile(join(a, absent)), { code: "ENOENT" }, absent);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("does not conflate distinct case-differing directories on a Case-sensitive APFS volume", { skip: process.platform !== "darwin" }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-cs-apfs-")));
  const mountPoint = join(root, "mnt");
  const dmg = join(root, "cs.dmg");
  let attached = false;
  try {
    await mkdir(mountPoint);
    execFileSync("/usr/bin/hdiutil", ["create", "-size", "8m", "-fs", "Case-sensitive APFS", "-volname", "SerikaCSTest", "-ov", dmg], { stdio: "ignore" });
    execFileSync("/usr/bin/hdiutil", ["attach", "-nobrowse", "-mountpoint", mountPoint, dmg], { stdio: "ignore" });
    attached = true;

    const vol = await realpath(mountPoint);
    const appLower = join(vol, "app"), appUpper = join(vol, "APP");
    const roLower = join(appLower, "read"), rwUpper = join(appLower, "READ");
    for (const dir of [roLower, rwUpper, appUpper]) await mkdir(dir, { recursive: true });
    await writeFile(join(appLower, "ok.txt"), "allowed");
    await writeFile(join(appUpper, "secret.txt"), "unauthorized-secret");

    const access = new DirectoryAccess({
      load: async () => [{ path: appLower, access: "readwrite" }, { path: roLower, access: "read" }],
      protectedPaths: [],
    });
    const host = createModuleHost([createReadFileModule(access)], { notify() {} });
    const call = async (name: string, path: string, directory?: string) => {
      const registered = host.tools.find(item => item.metadata.name === name)!;
      const result = await registered.tool.execute!(
        { path, ...(directory ? { directory } : {}), content: "written" },
        { toolCallId: "cs-apfs", messages: [], context: {} },
      );
      assert.ok(result && typeof result === "object" && "ok" in result);
      if (result.ok) return "ok";
      assert.ok("error" in result && result.error && typeof result.error === "object" && "code" in result.error);
      return result.error.code;
    };

    // Distinct unauthorized sibling directory APP must never match authorized app.
    assert.equal(await call("read_file", join(appUpper, "secret.txt")), "PATH_OUTSIDE_WORKSPACE");
    assert.equal(await call("write_file", join(appUpper, "pwned.txt")), "PATH_OUTSIDE_WORKSPACE");
    assert.equal(await call("read_file", "secret.txt", appUpper), "PATH_OUTSIDE_WORKSPACE");
    await assert.rejects(readFile(join(appUpper, "pwned.txt")), { code: "ENOENT" });
    assert.equal(await readFile(join(appUpper, "secret.txt"), "utf8"), "unauthorized-secret");

    // Authorized directory app works, read stays read-only, and distinct READ under app follows app's readwrite grant.
    assert.equal(await call("read_file", join(appLower, "ok.txt")), "ok");
    assert.equal(await call("write_file", join(roLower, "denied.txt")), "READ_ONLY_DIRECTORY");
    await assert.rejects(readFile(join(roLower, "denied.txt")), { code: "ENOENT" });
    assert.equal(await call("write_file", join(rwUpper, "allowed.txt")), "ok");
    assert.equal(await readFile(join(rwUpper, "allowed.txt"), "utf8"), "written");
  } finally {
    if (attached) {
      try { execFileSync("/usr/bin/hdiutil", ["detach", mountPoint, "-force"], { stdio: "ignore" }); } catch {}
    }
    await rm(root, { recursive: true, force: true });
  }
});

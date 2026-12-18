import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildNotificationHelper } from "./build-notification-helper.mjs";
import { installLocalLauncher } from "./install-local.mjs";
import { prepareMacLauncher, registerTaskResultScheme } from "./mac-launcher.mjs";

async function installFixture() {
  const root = await mkdtemp(join(tmpdir(), "serika-local-install-"));
  const desktop = join(root, "desktop");
  const applicationsDirectory = join(root, "Applications");
  const bundle = async (version, owner = desktop) => {
    const path = join(owner, "dist", `local-${version}`, "Serika.app");
    await mkdir(join(path, "Contents/Resources"), { recursive: true });
    await writeFile(join(path, "Contents/Resources/serika-local.json"), JSON.stringify({ desktop: owner, version }));
    return path;
  };
  return { root, desktop, applicationsDirectory, bundle };
}

test("local launcher registers task-result scheme once, preserves cached markers, and rejects foreign checkouts", async () => {
  const commands = [];
  assert.equal(registerTaskResultScheme("/fixture/Info.plist", (_file, args) => {
    commands.push(args[1]);
    if (args[1].startsWith("Print")) throw new Error("missing key");
    return "";
  }), true);
  assert.equal(commands.includes("Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string serika"), true);
  assert.equal(registerTaskResultScheme("/fixture/Info.plist", () => "serika\n"), false);
  assert.throws(() => registerTaskResultScheme("/fixture/Info.plist", () => "another-app\n"), /unexpected/);

  const root = await mkdtemp(join(tmpdir(), "serika-launcher-identity-"));
  try {
    const desktop = join(root, "desktop");
    const bundle = join(desktop, "dist/local-44.4.5/Serika.app");
    const marker = join(bundle, "Contents/Resources/serika-local.json");
    await mkdir(join(bundle, "Contents/Resources"), { recursive: true });
    const run = (file, args) => {
      if (args[1] === "Print :CFBundleShortVersionString") return "44.4.5\n";
      if (args[1] === "Print :CFBundleURLTypes:0:CFBundleURLSchemes:0") return "serika\n";
      assert.equal(file, "/usr/bin/codesign");
      assert.equal(args[0], "--verify");
      return "";
    };
    const before = JSON.stringify({ desktop, version: "44.4.5" });
    await writeFile(marker, before);
    assert.deepEqual(await prepareMacLauncher(`${desktop}/`, join(root, "Electron.app/Contents/MacOS/Electron"), run, async () => false), {
      bundle,
      executable: join(bundle, "Contents/MacOS/Serika"),
    });
    assert.equal(await readFile(marker, "utf8"), before);
    await writeFile(marker, JSON.stringify({ desktop: join(root, "other-checkout"), version: "44.4.5" }));
    await assert.rejects(prepareMacLauncher(`${desktop}/`, join(root, "Electron.app/Contents/MacOS/Electron"), run), /another checkout/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("installLocalLauncher links same-checkout bundles, enforces explicit migration ownership, and refuses user files", async () => {
  const f = await installFixture();
  try {
    const oldBundle = await f.bundle("44.4.4");
    const newBundle = await f.bundle("44.4.5");
    const registered = [];
    const first = await installLocalLauncher({ ...f, desktop: `${f.desktop}/`, bundle: oldBundle, register: (p) => registered.push(p) });
    assert.equal(await readlink(first.installedPath), oldBundle);
    await installLocalLauncher({ ...f, bundle: newBundle, register: (p) => registered.push(p) });
    assert.equal(await readlink(first.installedPath), newBundle);
    assert.equal(registered.length, 2);

    const oldDesktop = join(f.root, "old-desktop");
    const foreignBundle = await f.bundle("44.4.6", oldDesktop);
    await rm(first.installedPath);
    await symlink(foreignBundle, first.installedPath);
    await assert.rejects(installLocalLauncher({ ...f, bundle: newBundle, register: () => {} }));
    await assert.rejects(installLocalLauncher({ ...f, bundle: newBundle, migrateFrom: join(f.root, "wrong"), register: () => {} }));
    const migrated = await installLocalLauncher({ ...f, bundle: newBundle, migrateFrom: oldDesktop, register: () => {}, unregister: () => {} });
    assert.equal(migrated.previousBundle, foreignBundle);
    assert.equal(await readlink(first.installedPath), newBundle);

    await rm(first.installedPath);
    await writeFile(first.installedPath, "user-owned");
    await assert.rejects(installLocalLauncher({ ...f, bundle: newBundle, register: () => {} }));
    assert.equal(await readFile(first.installedPath, "utf8"), "user-owned");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("native notification helper validates worker protocol and rejects injection arguments", { skip: process.platform !== "darwin" }, async () => {
  const built = await buildNotificationHelper(fileURLToPath(new URL("..", import.meta.url)));
  const link = `serika://task-result/task_1?workspace=${"a".repeat(64)}`;
  for (const args of [
    ["-title", "Serika", "-message", "fixture"],
    ["-request-authorization", "-title", "Serika", "-message", "fixture"],
    ["-title", "Serika", "-message", "fixture", "-group", link, "-open", link],
  ]) {
    assert.equal(execFileSync(built.executable, ["-validate", ...args], { encoding: "utf8" }).trim(), "valid");
  }
  for (const args of [
    ["-message", "fixture", "-execute", "touch /tmp/not-authorized"],
    ["-message", "fixture", "-message", "duplicate"],
    ["-message", "fixture", "-open", "https://example.com"],
    ["-message", "fixture", "-open", link],
    ["-request-authorization", "-message", "fixture", "-group", link, "-open", link],
    ["-message", "fixture", "-group", `${link}\n`, "-open", `${link}\n`],
    ["-diagnose", "-message", "fixture"],
  ]) {
    assert.equal(spawnSync(built.executable, ["-validate", ...args]).status, 2);
  }
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", built.bundle]);
});

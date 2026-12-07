import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveTuiModuleConfig } from "./tui-module-config.js";
import { availableInputTokens, defaultContextBudget } from "./context-budget.js";

function configArgs(configPath: string) {
  return { configPath } as Parameters<typeof resolveTuiModuleConfig>[0];
}

async function createConfigWorkspace(): Promise<{
  root: string;
  configDirectory: string;
  workspace: string;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "runloom-config-")));
  const configDirectory = join(root, "config");
  const workspace = join(configDirectory, "workspace");
  await mkdir(workspace, { recursive: true });
  return { root, configDirectory, workspace };
}

async function writeConfig(
  configDirectory: string,
  value: unknown,
  name = "runloom.json",
): Promise<string> {
  const configPath = join(configDirectory, name);
  await writeFile(configPath, JSON.stringify(value), "utf8");
  return configPath;
}

describe("resolveTuiModuleConfig", () => {
  it("rejects v1 before legacy-field parsing with an explicit offline upgrade command", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const path = await writeConfig(configDirectory, { version: 1, authorizedDirectory: workspace, desktopAutonomy: { authorizedDirectory: workspace }, modules: {} });
    await assert.rejects(resolveTuiModuleConfig(configArgs(path), { cwd: configDirectory }), {
      message: `配置为 v1，请运行 '${process.execPath}' '${fileURLToPath(new URL("../scripts/config-upgrade.mjs", import.meta.url))}' '--config' '${path}' '--upgrade' 升级`,
    });
  });
  it("rejects legacy configuration fields and requires the offline importer", async () => {
    const { configDirectory } = await createConfigWorkspace();
    for (const config of [
      { version: 2, workspace: "./workspace", modules: {} },
      { version: 2, authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }], desktopAutonomy: { workspaceRoot: "./workspace" }, modules: {} },
      { version: 2, modules: { memory: { enabled: true, writePolicy: "review" } } },
    ]) {
      const path = await writeConfig(configDirectory, config);
      await assert.rejects(resolveTuiModuleConfig(configArgs(path), { cwd: configDirectory }), /offline home importer/);
    }
  });
  it("keeps local Computer Use opt-in with an external config and trusted executable", { skip: process.platform !== "darwin" }, async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const computer = { enabled: true, executable: process.execPath, allowedBundleIds: ["com.apple.TextEdit"] };
    const path = await writeConfig(configDirectory, { version: 2, authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }], modules: { computer } });
    const resolved = await resolveTuiModuleConfig(configArgs(path), { cwd: configDirectory });
    assert.equal(resolved.enabled.computer, true);
    assert.equal(resolved.computer?.executable, await realpath(process.execPath));
    const inside = await writeConfig(workspace, { version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }], modules: { computer } });
    await assert.rejects(resolveTuiModuleConfig(configArgs(inside), { cwd: workspace }), /outside the workspace/);
    const localExecutable = join(workspace, "driver");
    await writeFile(localExecutable, "not executed");
    const untrusted = await writeConfig(configDirectory, { version: 2, authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }], modules: { computer: { ...computer, executable: localExecutable } } });
    await assert.rejects(resolveTuiModuleConfig(configArgs(untrusted), { cwd: configDirectory }), /executable must be outside/);
    for (const definition of [{ enabled: true }, { ...computer, allowedBundleIds: ["*"] }]) {
      const bad = await writeConfig(configDirectory, { version: 2, modules: { computer: definition } });
      await assert.rejects(resolveTuiModuleConfig(configArgs(bad), { cwd: configDirectory }), /schema/);
    }
  });
  it("loads and normalizes a Docker shell sandbox configuration", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    await mkdir(join(workspace, "src"));
    await mkdir(join(workspace, "reports"));
    await writeFile(join(workspace, "package.json"), "{}", "utf8");
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
      projectDirectory: "./workspace",
      modules: {
        shell: {
          enabled: true,
          sandbox: {
            backend: "docker",
            image: "node:22-bookworm-slim",
            readablePaths: ["package.json", "src/", "src"],
            writablePaths: ["reports/"],
          },
        },
      },
    });

    const resolved = await resolveTuiModuleConfig(configArgs(configPath), {
      cwd: configDirectory,
    });

    assert.equal(resolved.workspaceRoot, await realpath(workspace));
    assert.deepEqual(resolved.shellSandbox, {
      backend: "docker",
      image: "node:22-bookworm-slim",
      readablePaths: ["package.json", "src"],
      writablePaths: ["reports"],
    });
  });

  it("requires a relative existing directory workspace for a shell sandbox", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const configs = [
      {
        name: "absolute-workspace.json",
        workspace: workspace,
        expected: /workspace must be relative/i,
      },
      {
        name: "missing-workspace.json",
        workspace: "./missing",
        expected: /workspace does not exist/i,
      },
    ];

    for (const value of configs) {
      const configPath = await writeConfig(configDirectory, {
        version: 2,
        authorizedDirectories: [{ path: workspace, access: "readwrite" }],
        projectDirectory: value.workspace,
        modules: {
          shell: {
            enabled: true,
            sandbox: {
              backend: "docker",
              image: "node:22-bookworm-slim",
              readablePaths: [],
              writablePaths: [],
            },
          },
        },
      }, value.name);
      await assert.rejects(
        resolveTuiModuleConfig(configArgs(configPath), { cwd: configDirectory }),
        value.expected,
      );
    }

    const filePath = join(configDirectory, "workspace-file.txt");
    await writeFile(filePath, "file", "utf8");
    const fileConfig = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: filePath, access: "readwrite" }],
      modules: {
        shell: {
          enabled: true,
          sandbox: {
            backend: "docker",
            image: "node:22-bookworm-slim",
            readablePaths: [],
            writablePaths: [],
          },
        },
      },
    }, "workspace-file.json");
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(fileConfig), { cwd: configDirectory }),
      /workspace is not a directory/i,
    );

    const workspaceLink = join(configDirectory, "workspace-link");
    await symlink(workspace, workspaceLink, "dir");
    const symlinkConfig = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: workspaceLink, access: "readwrite" }],
      modules: {
        shell: {
          enabled: true,
          sandbox: {
            backend: "docker",
            image: "node:22-bookworm-slim",
            readablePaths: [],
            writablePaths: [],
          },
        },
      },
    }, "symlink-workspace.json");
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(symlinkConfig), { cwd: configDirectory }),
      /实际目录.*重新选择目录/,
    );
  });

  it("rejects missing, symlinked, and non-directory writable sandbox paths", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    await mkdir(join(workspace, "docs"));
    await writeFile(join(workspace, "package.json"), "{}", "utf8");
    await writeFile(join(workspace, "file.txt"), "file", "utf8");
    await symlink(join(workspace, "docs"), join(workspace, "docs-link"), "dir");

    const values = [
      {
        name: "missing-mount.json",
        readablePaths: ["missing"],
        writablePaths: [],
        expected: /mount path does not exist/i,
      },
      {
        name: "symlink-mount.json",
        readablePaths: ["docs-link"],
        writablePaths: [],
        expected: /symlink/i,
      },
      {
        name: "file-writable-mount.json",
        readablePaths: [],
        writablePaths: ["file.txt"],
        expected: /writable sandbox path must be a directory/i,
      },
    ];

    for (const value of values) {
      const configPath = await writeConfig(configDirectory, {
        version: 2,
        authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
        projectDirectory: "./workspace",
        modules: {
          shell: {
            enabled: true,
            sandbox: {
              backend: "docker",
              image: "node:22-bookworm-slim",
              readablePaths: value.readablePaths,
              writablePaths: value.writablePaths,
            },
          },
        },
      }, value.name);
      await assert.rejects(
        resolveTuiModuleConfig(configArgs(configPath), { cwd: configDirectory }),
        value.expected,
      );
    }
  });

  it("requires shell.sandbox to be enabled and keeps its config outside the workspace", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const disabledPath = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
      projectDirectory: "./workspace",
      modules: {
        shell: {
          enabled: false,
          sandbox: {
            backend: "docker",
            image: "node:22-bookworm-slim",
            readablePaths: [],
            writablePaths: [],
          },
        },
      },
    }, "sandbox-disabled.json");
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(disabledPath), { cwd: configDirectory }),
      /shell\.sandbox requires shell\.enabled/i,
    );

    const insidePath = await writeConfig(workspace, {
      version: 2,
      authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      projectDirectory: ".",
      modules: {
        shell: {
          enabled: true,
          sandbox: {
            backend: "docker",
            image: "node:22-bookworm-slim",
            readablePaths: [],
            writablePaths: [],
          },
        },
      },
    }, "sandbox-inside.json");
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(insidePath), { cwd: workspace }),
      /config with sandbox.*outside the workspace/i,
    );
  });

  it("loads persistent file authorization rules with the configured workspace", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
      modules: { "read-file": { enabled: true } },
      fileAuthorizations: [
        {
          tools: ["read_file", "search_files"],
          allowedPaths: ["docs/", "reports"],
        },
      ],
    });

    const resolved = await resolveTuiModuleConfig(configArgs(configPath), {
      cwd: configDirectory,
    });

    assert.equal(resolved.workspaceRoot, await realpath(workspace));
    assert.equal(resolved.fileAuthorizations.length, 1);
    assert.deepEqual(resolved.fileAuthorizations[0]?.tools, [
      "read_file",
      "search_files",
    ]);
    assert.deepEqual(resolved.fileAuthorizations[0]?.allowedPaths, [
      "docs",
      "reports",
    ]);
  });

  it("rejects invalid persistent authorization tools and paths", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const invalidValues = [
      {
        version: 2,
        authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
        modules: { "read-file": { enabled: true } },
        fileAuthorizations: [
          { tools: ["shell_exec"], allowedPaths: ["docs"] },
        ],
      },
      {
        version: 2,
        authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
        modules: { "read-file": { enabled: true } },
        fileAuthorizations: [
          { tools: ["read_file"], allowedPaths: ["../outside"] },
        ],
      },
    ];

    for (const [index, value] of invalidValues.entries()) {
      const configPath = await writeConfig(
        configDirectory,
        value,
        `invalid-file-authorization-${index}.json`,
      );
      await assert.rejects(
        resolveTuiModuleConfig(configArgs(configPath), {
          cwd: configDirectory,
        }),
        /(Invalid|authorization|tool|path)/i,
      );
    }
  });

  it("rejects persistent authorization when the config file is inside the workspace", async () => {
    const { workspace } = await createConfigWorkspace();
    const configPath = await writeConfig(workspace, {
      version: 2,
      authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      modules: { "read-file": { enabled: true } },
      fileAuthorizations: [
        { tools: ["read_file"], allowedPaths: ["docs"] },
      ],
    });

    await assert.rejects(
      resolveTuiModuleConfig(configArgs(configPath), { cwd: workspace }),
      /(outside|workspace|authorization)/i,
    );
  });

  it("rejects an outside config symlink that resolves into the workspace", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const insidePath = await writeConfig(workspace, {
      version: 2,
      authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
      modules: { "read-file": { enabled: true } },
      fileAuthorizations: [
        { tools: ["read_file"], allowedPaths: ["docs"] },
      ],
    }, "inside.json");
    const linkPath = join(configDirectory, "linked.json");
    await symlink(insidePath, linkPath);

    await assert.rejects(
      resolveTuiModuleConfig(configArgs(linkPath), { cwd: configDirectory }),
      /outside the workspace/,
    );
  });

  it("uses strict config modules with omitted modules disabled", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
      modules: {
        "read-file": { enabled: true },
        todoist: { enabled: true },
      },
    });

    const resolved = await resolveTuiModuleConfig(configArgs("runloom.json"), {
      cwd: configDirectory,
      todoistTimeZone: "UTC",
    });

    assert.equal(resolved.configPath, configPath);
    assert.equal(resolved.workspaceRoot, await realpath(workspace));
    assert.deepEqual(resolved.enabled, {
      pomodoro: false,
      "read-file": true,
      memory: false,
      checkpoint: false,
      task: false,
      todoist: true,
      shell: false,
      web: false,
      computer: false,
      terminal: false,
    });
    assert.equal(resolved.autoConsolidate, false);
    assert.equal(resolved.todoistTimeZone, "Asia/Shanghai");
    if (resolved.configPath !== null) {
      assert.equal(dirname(resolved.configPath), configDirectory);
    }
  });

  it("enables the public web reader without requiring a workspace", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      modules: { web: { enabled: true } },
    }, "web.json");

    const resolved = await resolveTuiModuleConfig(configArgs(configPath), {
      cwd: configDirectory,
    });

    assert.equal(resolved.workspaceRoot, null);
    assert.equal(resolved.enabled.web, true);
    assert.equal(resolved.webSearchEnabled, false);
    assert.equal(resolved.webFeedEnabled, false);
    assert.equal(resolved.shellSandbox, null);
    assert.equal(resolved.contextCompaction.enabled, false);
  });

  it("validates an explicitly enabled context-compaction budget", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      modules: {},
      contextCompaction: {
        enabled: true,
        contextWindowTokens: 16_000,
        maxOutputTokens: 2_000,
        safetyMarginTokens: 500,
        keepRecentTokens: 4_000,
        summaryMaxOutputTokens: 800,
      },
    }, "context-compaction.json");

    const resolved = await resolveTuiModuleConfig(configArgs(configPath), {
      cwd: configDirectory,
    });
    assert.deepEqual(resolved.contextCompaction, {
      enabled: true,
      contextWindowTokens: 16_000,
      maxOutputTokens: 2_000,
      safetyMarginTokens: 500,
      keepRecentTokens: 4_000,
      summaryMaxOutputTokens: 800,
    });
    assert.equal(availableInputTokens(resolved.contextCompaction), 13_500);
  });

  it("reads explicit context modes without changing their input budgets or independent summary chunks", async () => {
    const { configDirectory } = await createConfigWorkspace();
    for (const mode of ["daily", "long-task"] as const) {
      const budget = ({ ...defaultContextBudget(), ...(mode === "long-task" ? { inputBudgetTokens: 400_000, keepRecentTokens: 64_000, summaryMaxOutputTokens: 8_000 } : {}) });
      const configPath = await writeConfig(configDirectory, {
        version: 2, modules: {}, contextCompaction: budget,
      }, `${mode}-context.json`);
      const resolved = await resolveTuiModuleConfig(configArgs(configPath), { cwd: configDirectory });
      assert.deepEqual(resolved.contextCompaction, budget);
      assert.equal(availableInputTokens(resolved.contextCompaction), mode === "daily" ? 256_000 : 400_000);
      assert.equal(resolved.contextCompaction.summaryInputChunkTokens, 32_000);
      assert.equal(resolved.contextCompaction.triggerRatio, 0.85);
    }
  });

  it("rejects invalid context mode thresholds, summary chunks and input budgets beyond the provider window", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const budget = defaultContextBudget();
    for (const patch of [
      { mode: "other" },
      { triggerRatio: 1 },
      { warningRatio: 0 },
      { warningRatio: 0.9, triggerRatio: 0.85 },
      { summaryInputChunkTokens: 23_999 },
      { summaryInputChunkTokens: 32_001 },
      { inputBudgetTokens: 1_000_000 },
    ]) {
      const configPath = await writeConfig(configDirectory, {
        version: 2, modules: {}, contextCompaction: { ...budget, ...patch },
      }, "invalid-mode-context.json");
      await assert.rejects(
        resolveTuiModuleConfig(configArgs(configPath), { cwd: configDirectory }),
        /Invalid TUI config schema|Invalid context compaction budget/,
      );
    }
  });

  it("rejects an enabled context budget with no room for recent history", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      modules: {},
      contextCompaction: {
        enabled: true,
        contextWindowTokens: 100,
        maxOutputTokens: 80,
        safetyMarginTokens: 30,
        keepRecentTokens: 1,
        summaryMaxOutputTokens: 10,
      },
    }, "invalid-context-compaction.json");
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(configPath), { cwd: configDirectory }),
      /Invalid context compaction budget/,
    );
  });

  it("keeps web search opt-in inside the web module", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      modules: { web: { enabled: true, search: { enabled: true } } },
    }, "web-search.json");

    const resolved = await resolveTuiModuleConfig(configArgs(configPath), {
      cwd: configDirectory,
    });

    assert.equal(resolved.enabled.web, true);
    assert.equal(resolved.webSearchEnabled, true);

    const searchWithoutWeb = await writeConfig(configDirectory, {
      version: 2,
      modules: { web: { enabled: false, search: { enabled: true } } },
    }, "search-without-web.json");
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(searchWithoutWeb), { cwd: configDirectory }),
      /web\.search requires web\.enabled to be true/,
    );
  });

  it("keeps feed reading opt-in and requires the web module", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      modules: { web: { enabled: true, feed: { enabled: true } } },
    }, "web-feed.json");
    const resolved = await resolveTuiModuleConfig(configArgs(configPath), {
      cwd: configDirectory,
    });
    assert.equal(resolved.enabled.web, true);
    assert.equal(resolved.webFeedEnabled, true);
    assert.equal(resolved.webSearchEnabled, false);

    const feedWithoutWeb = await writeConfig(configDirectory, {
      version: 2,
      modules: { web: { enabled: false, feed: { enabled: true } } },
    }, "feed-without-web.json");
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(feedWithoutWeb), { cwd: configDirectory }),
      /web\.feed requires web\.enabled to be true/,
    );
  });

  it("rejects relative directory grants and accepts the actual absolute directory independently of cwd", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const nestedDirectory = join(configDirectory, "nested");
    await mkdir(nestedDirectory);
    const configPath = await writeConfig(nestedDirectory, {
      version: 2,
      authorizedDirectories: [{ path: "../workspace", access: "readwrite" }],
      modules: { memory: { enabled: true } },
    });

    await assert.rejects(resolveTuiModuleConfig(configArgs(configPath), { cwd: tmpdir() }), /实际目录的绝对路径.*重新选择目录/);
    await writeFile(configPath, JSON.stringify({ version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      modules: { memory: { enabled: true } } }));
    const resolved = await resolveTuiModuleConfig(configArgs(configPath), { cwd: tmpdir() });
    assert.equal(resolved.workspaceRoot, workspace);
  });

  it("supports memory auto consolidation only when memory is enabled", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
      modules: {
        memory: { enabled: true, autoConsolidate: true },
      },
    });

    const resolved = await resolveTuiModuleConfig(configArgs(configPath), {
      cwd: configDirectory,
    });
    assert.equal(resolved.autoConsolidate, true);
    assert.equal(resolved.workspaceRoot, await realpath(workspace));

    const disabledPath = await writeConfig(configDirectory, {
      version: 2,
      modules: { memory: { enabled: false, autoConsolidate: true } },
    }, "disabled-memory.json");
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(disabledPath), { cwd: configDirectory }),
      /memory\.autoConsolidate requires memory\.enabled to be true/,
    );
  });

  it("requires workspace for workspace modules but allows Todoist alone", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const todoistPath = await writeConfig(configDirectory, {
      version: 2,
      modules: { todoist: { enabled: true, timeZone: "UTC" } },
    });
    const todoist = await resolveTuiModuleConfig(configArgs(todoistPath), {
      cwd: configDirectory,
      todoistTimeZone: "America/Los_Angeles",
    });
    assert.equal(todoist.workspaceRoot, null);
    assert.equal(todoist.todoistTimeZone, "UTC");

    const fileOnlyPath = await writeConfig(configDirectory, {
      version: 2,
      modules: { "read-file": { enabled: true } },
    }, "file-only.json");
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(fileOnlyPath), { cwd: configDirectory }),
      /TUI config requires projectDirectory when read-file, memory, checkpoint, task, or shell is enabled/,
    );
  });

  it("keeps checkpoint independently disabled by default and requires projectDirectory when enabled", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const disabledPath = await writeConfig(configDirectory, {
      version: 2,
      modules: { memory: { enabled: false } },
    }, "checkpoint-default-off.json");
    const disabled = await resolveTuiModuleConfig(configArgs(disabledPath), {
      cwd: configDirectory,
    });
    assert.equal(disabled.enabled.checkpoint, false);

    const noWorkspacePath = await writeConfig(configDirectory, {
      version: 2,
      modules: { checkpoint: { enabled: true }, memory: { enabled: false } },
    }, "checkpoint-no-workspace.json");
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(noWorkspacePath), { cwd: configDirectory }),
      /requires projectDirectory when read-file, memory, checkpoint, task, or shell is enabled/,
    );

    const enabledPath = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
      modules: { checkpoint: { enabled: true }, memory: { enabled: false } },
    }, "checkpoint-memory-independent.json");
    const enabled = await resolveTuiModuleConfig(configArgs(enabledPath), {
      cwd: configDirectory,
    });
    assert.equal(enabled.enabled.checkpoint, true);
    assert.equal(enabled.enabled.memory, false);
    assert.equal(enabled.workspaceRoot, await realpath(workspace));
  });

  it("rejects unknown keys, modules, versions, and bare module booleans", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const invalidValues = [
      { version: 2, modules: {}, extra: true },
      { version: 2, modules: { calendar: { enabled: true } } },
      { version: 3, modules: {} },
      { version: 2, modules: { pomodoro: true } },
      { version: 2, modules: { memory: { enabled: true }, extra: true } },
      { version: 2, authorizedDirectories: [{ path: "   ", access: "readwrite" }], modules: {} },
      { version: 2, modules: { todoist: { enabled: true, timeZone: "   " } } },
    ];

    for (const [index, value] of invalidValues.entries()) {
      const configPath = await writeConfig(configDirectory, value, `invalid-${index}.json`);
      await assert.rejects(
        resolveTuiModuleConfig(configArgs(configPath), { cwd: configDirectory }),
        /Invalid TUI config schema/,
      );
    }
  });

  it("enables shell only with an explicit config and requires workspace", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }],
      modules: { shell: { enabled: true } },
    });

    const resolved = await resolveTuiModuleConfig(configArgs(configPath), {
      cwd: configDirectory,
    });
    assert.equal(resolved.workspaceRoot, await realpath(workspace));
    assert.equal(resolved.enabled.shell, true);

    const noWorkspacePath = await writeConfig(
      configDirectory,
      { version: 2, modules: { shell: { enabled: true } } },
      "shell-no-workspace.json",
    );
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(noWorkspacePath), { cwd: configDirectory }),
      /TUI config requires projectDirectory when read-file, memory, checkpoint, task, or shell is enabled/,
    );
  });

  it("rejects malformed JSON and does not fall back to legacy settings", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const configPath = join(configDirectory, "malformed.json");
    await writeFile(configPath, '{"version":1,', "utf8");

    await assert.rejects(
      resolveTuiModuleConfig(configArgs(configPath), {
        cwd: configDirectory,
        todoistTimeZone: "UTC",
      }),
      /Invalid TUI config JSON/,
    );
  });

  it("preserves the legacy CLI behavior and only uses its passed timezone", async () => {
    const { root, workspace } = await createConfigWorkspace();
    const resolved = await resolveTuiModuleConfig(
      {
        workspace: "config/workspace",
        autoConsolidate: true,
        todoistEnabled: true,
      },
      { cwd: root, todoistTimeZone: "UTC" },
    );

    assert.equal(resolved.configPath, null);
    assert.equal(resolved.workspaceRoot, await realpath(workspace));
    assert.deepEqual(resolved.enabled, {
      pomodoro: true,
      "read-file": true,
      memory: true,
      checkpoint: false,
      task: true,
      todoist: true,
      shell: false,
      web: false,
      computer: false,
      terminal: false,
    });
    assert.equal(resolved.autoConsolidate, true);
    assert.equal(resolved.todoistTimeZone, "UTC");
  });

  it("rejects config mode combined with module selection arguments", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const configPath = await writeConfig(configDirectory, {
      version: 2,
      modules: {},
    });

    for (const extra of [
      { workspace: "workspace" },
      { todoistEnabled: true },
      { autoConsolidate: true },
    ]) {
      await assert.rejects(
        resolveTuiModuleConfig(
          { ...configArgs(configPath), ...extra },
          { cwd: configDirectory },
        ),
        /--config cannot be combined with module selection options/,
      );
    }
  });

  it("keeps the primary run at 8 steps unless config sets a bounded maxSteps", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const defaultPath = await writeConfig(configDirectory, {
      version: 2,
      modules: {},
    }, "default-steps.json");
    const raisedPath = await writeConfig(configDirectory, {
      version: 2,
      modules: {},
      run: { maxSteps: 16 },
    }, "raised-steps.json");
    const tooHighPath = await writeConfig(configDirectory, {
      version: 2,
      modules: {},
      run: { maxSteps: 33 },
    }, "too-many-steps.json");

    assert.equal(
      (await resolveTuiModuleConfig(configArgs(defaultPath), { cwd: configDirectory })).maxSteps,
      8,
    );
    assert.equal(
      (await resolveTuiModuleConfig(configArgs(raisedPath), { cwd: configDirectory })).maxSteps,
      16,
    );
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(tooHighPath), { cwd: configDirectory }),
      /Invalid TUI config schema/,
    );
  });

  it("bounds the primary Run timeout independently of maxSteps", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const defaultPath = await writeConfig(configDirectory, {
      version: 2,
      modules: {},
    }, "default-timeout.json");
    const raisedPath = await writeConfig(configDirectory, {
      version: 2,
      modules: {},
      run: { totalTimeoutMs: 1_800_000 },
    }, "raised-timeout.json");
    assert.equal(
      (await resolveTuiModuleConfig(configArgs(defaultPath), { cwd: configDirectory })).totalTimeoutMs,
      120_000,
    );
    const raised = await resolveTuiModuleConfig(configArgs(raisedPath), { cwd: configDirectory });
    assert.equal(raised.totalTimeoutMs, 1_800_000);
    assert.equal(raised.maxSteps, 8);
    for (const [name, totalTimeoutMs] of [["zero", 0], ["negative", -1], ["fraction", 1.5], ["too-high", 1_800_001]] as const) {
      const path = await writeConfig(configDirectory, {
        version: 2,
        modules: {},
        run: { totalTimeoutMs },
      }, `${name}-timeout.json`);
      await assert.rejects(
        resolveTuiModuleConfig(configArgs(path), { cwd: configDirectory }),
        /Invalid TUI config schema/,
      );
    }
  });

  it("bounds the Shell command timeout without changing the Run budget", async () => {
    const { configDirectory } = await createConfigWorkspace();
    const defaultPath = await writeConfig(configDirectory, {
      version: 2, authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }], modules: { shell: { enabled: true } },
    }, "shell-default-timeout.json");
    const raisedPath = await writeConfig(configDirectory, {
      version: 2, authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }], modules: { shell: { enabled: true, timeoutMs: 600_000 } },
    }, "shell-raised-timeout.json");
    const defaults = await resolveTuiModuleConfig(configArgs(defaultPath), { cwd: configDirectory });
    assert.equal(defaults.shellTimeoutMs, 30_000);
    const raised = await resolveTuiModuleConfig(configArgs(raisedPath), { cwd: configDirectory });
    assert.equal(raised.shellTimeoutMs, 600_000);
    assert.equal(raised.totalTimeoutMs, 120_000);
    for (const [name, timeoutMs] of [["zero", 0], ["fraction", 1.5], ["too-high", 600_001]] as const) {
      const path = await writeConfig(configDirectory, {
        version: 2, authorizedDirectories: [{ path: join(configDirectory, "workspace"), access: "readwrite" }], modules: { shell: { enabled: true, timeoutMs } },
      }, `shell-${name}-timeout.json`);
      await assert.rejects(
        resolveTuiModuleConfig(configArgs(path), { cwd: configDirectory }),
        /Invalid TUI config schema/,
      );
    }
  });

  it("validates static mcpServers allowlist config and rejects workspace-internal paths or inline env secrets", async () => {
    const { configDirectory, workspace } = await createConfigWorkspace();
    const validPath = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      modules: {},
      mcpServers: [{
        id: "local_docs-1",
        enabled: true,
        command: process.execPath,
        args: ["--version"],
        cwd: configDirectory,
        envKeys: ["MCP_PUBLIC_TAG", "MCP_PUBLIC_TAG"],
        allowedTools: ["search_docs", "search_docs"],
        timeoutMs: 15_000,
      }],
    }, "mcp-valid.json");
    const resolved = await resolveTuiModuleConfig(configArgs(validPath), { cwd: configDirectory });
    assert.equal(resolved.mcpServers.length, 1);
    assert.deepEqual(resolved.mcpServers[0], {
      id: "local_docs-1",
      enabled: true,
      command: await realpath(process.execPath),
      args: ["--version"],
      cwd: configDirectory,
      envKeys: ["MCP_PUBLIC_TAG"],
      allowedTools: ["search_docs"],
      timeoutMs: 15_000,
    });

    const insideConfig = await writeConfig(workspace, {
      version: 2,
      authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      modules: {},
      mcpServers: [{ id: "inside", enabled: false, command: "node" }],
    });
    await assert.rejects(resolveTuiModuleConfig(configArgs(insideConfig), { cwd: workspace }), /outside the workspace/);

    const insideExec = join(workspace, "mcp-bin");
    await writeFile(insideExec, "not executed", "utf8");
    const badExec = await writeConfig(configDirectory, {
      version: 2,
      authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      modules: {},
      mcpServers: [{ id: "bad-bin", enabled: true, command: insideExec }],
    }, "mcp-inside-exec.json");
    await assert.rejects(resolveTuiModuleConfig(configArgs(badExec), { cwd: configDirectory }), /executable must be outside/);

    for (const [label, mcpServers] of [
      ["inline-env", [{ id: "leak", enabled: true, command: "node", env: { API_KEY: "secret" } }]],
      ["double-underscore-id", [{ id: "bad__id", enabled: true, command: "node" }]],
      ["relative-cmd", [{ id: "rel", enabled: true, command: "./server.js" }]],
      ["loader-env", [{ id: "ldr", enabled: true, command: "node", envKeys: ["NODE_OPTIONS"] }]],
      ["duplicate-id", [{ id: "dup", enabled: true, command: "node" }, { id: "dup", enabled: false, command: "node" }]],
    ] as const) {
      const bad = await writeConfig(configDirectory, { version: 2, modules: {}, mcpServers }, `mcp-${label}.json`);
      await assert.rejects(resolveTuiModuleConfig(configArgs(bad), { cwd: configDirectory }), /Invalid TUI config schema/);
    }
  });

  it("rejects config.json and computer.executable inside any authorized directory including multi-directory and case variants", async () => {
    const { configDirectory, workspace: dir1 } = await createConfigWorkspace();
    const dir2 = join(configDirectory, "second-dir");
    await mkdir(dir2, { recursive: true });
    const authorizedDirectories = [
      { path: dir1, access: "readwrite" as const },
      { path: dir2, access: "readwrite" as const },
    ];

    // Config placed inside the second authorized directory with projectDirectory=null and no mcpServers must fail.
    const configInSecondDir = await writeConfig(dir2, {
      version: 2,
      projectDirectory: null,
      authorizedDirectories,
      modules: {},
      automation: { hooks: [] },
    });
    await assert.rejects(
      resolveTuiModuleConfig(configArgs(configInSecondDir), { cwd: configDirectory }),
      /must be outside the workspace/,
    );

    if (process.platform === "darwin") {
      const secondExec = join(dir2, "cua-driver");
      await writeFile(secondExec, "#!/bin/sh\nexit 0\n", "utf8");

      // computer.executable inside the second authorized directory when projectDirectory is null.
      const badExecNullProject = await writeConfig(configDirectory, {
        version: 2,
        projectDirectory: null,
        authorizedDirectories,
        modules: {
          computer: { enabled: true, executable: secondExec, allowedBundleIds: ["com.apple.TextEdit"] },
        },
      }, "computer-in-dir2-null-project.json");
      await assert.rejects(
        resolveTuiModuleConfig(configArgs(badExecNullProject), { cwd: configDirectory }),
        /Computer driver executable must be outside the workspace/,
      );

      // computer.executable inside the second authorized directory when projectDirectory points to dir1.
      const badExecOtherProject = await writeConfig(configDirectory, {
        version: 2,
        projectDirectory: dir1,
        authorizedDirectories,
        modules: {
          computer: { enabled: true, executable: join(configDirectory, "SECOND-DIR", "CUA-DRIVER"), allowedBundleIds: ["com.apple.TextEdit"] },
        },
      }, "computer-in-dir2-case-variant.json");
      await assert.rejects(
        resolveTuiModuleConfig(configArgs(badExecOtherProject), { cwd: configDirectory }),
        /Computer driver executable must be outside the workspace/,
      );
    }
  });
});

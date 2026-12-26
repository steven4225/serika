import type { ControllerKernel } from "./controller-kernel.js";
import type { MemoryResult } from "./memory-types.js";
import { memoryControlFailure } from "./memory-controls.js";
import { RecipeError, recipeChangeSchema, type RecipeChange, type RecipeEntry } from "./recipe-store.js";

/** Saved Shell command recipes. */
export interface AssistantRecipeControls {
  list(): Promise<MemoryResult<RecipeEntry[]>>;
  change(input: RecipeChange): Promise<MemoryResult<RecipeEntry>>;
}

function unavailableMessage(k: ControllerKernel): string {
  const { app } = k;
  if (!k.isClosed() && app.moduleConfig?.enabled.shell && !app.moduleConfig.projectDirectory && app.moduleConfig.authorizedDirectories.length > 1) {
    return "当前授权了多个目录且未固定默认工作目录，为避免跨目录误执行暂未启用命令配方。";
  }
  return "请先启用命令执行并添加授权目录后再使用命令配方。";
}

function recipeChangeFailureMessage(error: unknown): string {
  if (error instanceof RecipeError) {
    if (error.code === "RECIPE_CHANGED") return "命令配方版本已变化或不存在，本次未覆盖原记录；请刷新核对当前版本后再试。";
    if (error.code === "RECIPE_INVALID_INPUT") return "所选配方参数或历史版本无效，未修改当前配方。";
    if (error.code === "RECIPE_FILE_INVALID") return "命令配方文件不可读或格式损坏，未覆盖原记录。";
    if (error.code === "RECIPE_CAPACITY") return "命令配方数量或大小已达上限，未写入新内容。";
  }
  return "配方变更结果未确认；请刷新核对实际状态，不会自动重试。";
}

export function createRecipeControls(k: ControllerKernel): AssistantRecipeControls {
  const { app } = k;
  return {
    list: async () => {
      if (k.isClosed() || !app.recipes) return memoryControlFailure("RECIPE_UNAVAILABLE", unavailableMessage(k));
      try { return { ok: true, value: await app.recipes.list(new AbortController().signal) }; }
      catch (error) { return memoryControlFailure(error instanceof RecipeError ? error.code : "READ_FAILED", "无法读取命令配方，原有配方记录未改动。"); }
    },
    change: async input => {
      const parsed = recipeChangeSchema.safeParse(input);
      if (!parsed.success) return memoryControlFailure("INVALID_INPUT", "Invalid recipe change");
      if (k.isClosed() || !app.recipes) return memoryControlFailure("RECIPE_UNAVAILABLE", unavailableMessage(k));
      if (!k.isIdle()) return memoryControlFailure("BUSY", "Recipe changes require an idle controller");
      return k.exclusive("recipe-change", async (signal): Promise<MemoryResult<RecipeEntry>> => {
        try {
          await k.ensureRecovered();
          const value = parsed.data;
          return { ok: true, value: await app.recipes!.change(value.id, value.expectedRevision, value.action, value.hash, signal) };
        } catch (error) { return memoryControlFailure(error instanceof RecipeError ? error.code : "WRITE_FAILED", recipeChangeFailureMessage(error)); }
      });
    },
  };
}

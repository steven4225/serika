import { assertAssemblyCombination, type AssistantAssembly } from "@serika/assistant";

export type TuiArgs = AssistantAssembly & { directory?: string; home?: string };

export function parseTuiArgs(args: readonly string[]): TuiArgs {
  const parsedArgs = args[0] === "--" ? args.slice(1) : args;
  let directory: string | undefined;
  let home: string | undefined;
  let threadId: string | undefined;
  let configPath: string | undefined;
  let workspace: string | undefined;
  let autoConsolidate = false;
  let todoistEnabled = false;

  const takeValue = (index: number, missingMessage: string, current?: string, dupFlag?: string): string => {
    const value = parsedArgs[index];
    if (!value || value.startsWith("--")) throw new Error(missingMessage);
    if (dupFlag && current !== undefined) throw new Error(`TUI accepts at most one ${dupFlag} option`);
    return value;
  };

  for (let i = 0; i < parsedArgs.length; i += 1) {
    const arg = parsedArgs[i];
    if (arg === "--home") home = takeValue(++i, "--home requires a directory", home, "--home");
    else if (arg === "--thread") threadId = takeValue(++i, "--thread requires an id");
    else if (arg === "--config") configPath = takeValue(++i, "--config requires a file path", configPath, "--config");
    else if (arg === "--workspace") workspace = takeValue(++i, "--workspace requires a directory", workspace, "--workspace");
    else if (arg === "--auto-consolidate") autoConsolidate = true;
    else if (arg === "--todoist") todoistEnabled = true;
    else if (arg?.startsWith("--")) throw new Error(`Unknown TUI option: ${arg}`);
    else {
      if (directory !== undefined) throw new Error("TUI accepts at most one transcript directory");
      directory = arg;
    }
  }

  const parsed: TuiArgs = {
    ...(home !== undefined ? { home } : {}),
    ...(directory !== undefined ? { directory } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(configPath !== undefined ? { configPath } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(autoConsolidate ? { autoConsolidate: true } : {}),
    ...(todoistEnabled ? { todoistEnabled: true } : {}),
  };
  assertAssemblyCombination(parsed);
  return parsed;
}

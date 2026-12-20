import type { RegisteredTool } from "@serika/ai-sdk-adapter";
import type { BeforeToolExecuteInput } from "@serika/core";
import type { ReminderConfirmationFields } from "./reminder-speech.js";
import type { HerdrControl, HerdrTarget } from "./herdr.js";

export type Dispose = () => void;

export interface ModuleCommand {
  name: string;
  execute(args: string): void | Promise<void>;
}

export interface ToolPermissionFacts {
  readonly scope?: { readonly kind: "origin" | "directoryPath"; readonly argument: string };
  readonly defaults?: {
    readonly approval?: "auto";
    readonly approvalAgents?: readonly string[];
    readonly remember?: "scope" | "never";
    readonly runAuthorization?: "scope" | "tool";
    readonly autonomy?: "allow";
  };
  readonly denialBlocksForRun?: readonly string[];
  confirmation?(input: BeforeToolExecuteInput): ToolConfirmationCard | Promise<ToolConfirmationCard | undefined> | undefined;
}

export type ToolConfirmationCard =
  | string
  | { text: string; reminder: ReminderConfirmationFields }
  | { text: string; herdr: { target: HerdrTarget; action: HerdrControl; selectionVersion: number } };

export interface InstructionRun {
  readonly autonomous: boolean;
  readonly entry?: "desktop" | "telegram" | undefined;
}

export interface ModuleContext {
  registerTool(tool: RegisteredTool, permission?: ToolPermissionFacts): void;
  registerCommand(command: ModuleCommand): void;
  addInstructions(text: string | ((run: InstructionRun) => string)): void;
  isAssembled(moduleId: string): boolean;
  notify(message: string): void;
}

export interface InstructionPlacement {
  readonly section: "lead" | "body";
  readonly rank: number;
}

export interface AgentModule {
  id: string;
  setup(context: ModuleContext): void | Dispose;
  instructionPlacement?: InstructionPlacement;
}

export interface ModuleHost {
  readonly tools: readonly RegisteredTool[];
  readonly commands: ReadonlyMap<string, ModuleCommand>;
  readonly toolPermissions: ReadonlyMap<string, ToolPermissionFacts>;
  readonly toolModules: ReadonlyMap<string, string>;
  instructions(moduleId: string, run?: InstructionRun): string;
  sectionInstructions(section: InstructionPlacement["section"], run?: InstructionRun): string;
  dispose(): void;
}

function disposeRecords(records: readonly (Dispose | undefined)[]): unknown[] {
  const errors: unknown[] = [];
  for (const dispose of records) {
    if (!dispose) continue;
    try { dispose(); } catch (error) { errors.push(error); }
  }
  return errors;
}

export function createModuleHost(
  modules: readonly AgentModule[],
  options: { notify(moduleId: string, message: string): void },
): ModuleHost {
  const moduleIds = new Set<string>();
  for (const module of modules) {
    if (moduleIds.has(module.id)) throw new Error(`Module already registered: ${module.id}`);
    moduleIds.add(module.id);
  }

  const tools: RegisteredTool[] = [];
  const commands = new Map<string, ModuleCommand>();
  const toolPermissions = new Map<string, ToolPermissionFacts>();
  const toolModules = new Map<string, string>();
  const instructions = new Map<string, ((run: InstructionRun) => string)[]>();
  const disposers: (Dispose | undefined)[] = [];

  const failStartup = (error: unknown, cleanup: readonly (Dispose | undefined)[]): never => {
    const cleanupErrors = disposeRecords(cleanup);
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], "Module host startup failed");
    throw error;
  };

  for (const module of modules) {
    const moduleTools: RegisteredTool[] = [];
    const modulePermissions = new Map<string, ToolPermissionFacts>();
    const moduleCommands = new Map<string, ModuleCommand>();
    const moduleInstructions: ((run: InstructionRun) => string)[] = [];
    let open = true;
    const assertOpen = () => { if (!open) throw new Error(`Module registration is closed: ${module.id}`); };

    const context: ModuleContext = {
      registerTool(tool, permission) {
        assertOpen();
        if (moduleTools.some(existing => existing.metadata.name === tool.metadata.name)) {
          throw new Error(`Tool already registered: ${tool.metadata.name}`);
        }
        moduleTools.push(tool);
        if (permission !== undefined) modulePermissions.set(tool.metadata.name, permission);
      },
      registerCommand(command) {
        assertOpen();
        if (moduleCommands.has(command.name)) throw new Error(`Command already registered: ${command.name}`);
        moduleCommands.set(command.name, command);
      },
      addInstructions(text) {
        assertOpen();
        moduleInstructions.push(typeof text === "string" ? () => text : text);
      },
      isAssembled: moduleId => moduleIds.has(moduleId),
      notify: message => options.notify(module.id, message),
    };

    let dispose: Dispose | undefined;
    try {
      const setupResult = module.setup(context);
      dispose = typeof setupResult === "function" ? setupResult : undefined;
    } catch (error) {
      open = false;
      failStartup(error, [...disposers].reverse());
    }
    open = false;

    for (const tool of moduleTools) {
      if (toolModules.has(tool.metadata.name)) {
        failStartup(new Error(`Tool already registered: ${tool.metadata.name}`), [dispose, ...[...disposers].reverse()]);
      }
    }
    for (const commandName of moduleCommands.keys()) {
      if (commands.has(commandName)) {
        failStartup(new Error(`Command already registered: ${commandName}`), [dispose, ...[...disposers].reverse()]);
      }
    }

    tools.push(...moduleTools);
    for (const tool of moduleTools) toolModules.set(tool.metadata.name, module.id);
    for (const [name, permission] of modulePermissions) toolPermissions.set(name, permission);
    if (moduleInstructions.length > 0) instructions.set(module.id, moduleInstructions);
    for (const [name, command] of moduleCommands) commands.set(name, command);
    disposers.push(dispose);
  }

  const defaultPlacement: InstructionPlacement = { section: "body", rank: Number.MAX_SAFE_INTEGER };
  const placed = modules
    .map((module, index) => ({ id: module.id, index, placement: module.instructionPlacement ?? defaultPlacement }))
    .sort((a, b) => a.placement.rank - b.placement.rank || a.index - b.index);
  const render = (moduleId: string, run: InstructionRun) => (instructions.get(moduleId) ?? []).map(part => part(run)).join("");

  let disposed = false;
  return {
    tools: Object.freeze([...tools]),
    commands: new Map(commands),
    toolPermissions: new Map(toolPermissions),
    toolModules: new Map(toolModules),
    instructions: (moduleId, run = { autonomous: false }) => render(moduleId, run),
    sectionInstructions: (section, run = { autonomous: false }) =>
      placed.filter(entry => entry.placement.section === section).map(entry => render(entry.id, run)).join(""),
    dispose() {
      if (disposed) return;
      disposed = true;
      const errors = disposeRecords([...disposers].reverse());
      if (errors.length > 0) throw new AggregateError(errors, "Module host disposal failed");
    },
  };
}

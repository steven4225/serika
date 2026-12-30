// Command hooks a RuntimeApp hands to an interactive host
// (the terminal UI today). The host renders and sequences them; the assistant
// owns what they do.

/** An idle command handled directly by the terminal adapter. */
export interface TuiCommand {
  execute(args: string): void | Promise<void>;
}

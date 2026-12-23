/** What a machine or service that offers sandboxes implements. Every method may be repeated safely. */
export interface SandboxProvider {
  readonly kind: string;
  /** Create the sandbox for `key`, or find it: the same key always gives the same reference. */
  open(key: string, signal: AbortSignal): Promise<string>;
  status(ref: string, signal: AbortSignal): Promise<SandboxStatus>;
  /**
   * Run a command and wait for its end. `op` is unique only within one sandbox. There, the same `op` is the same
   * command: a repeated call never starts it again and gives its result. Aborting `signal` stops only the waiting; `stop()` stops the command.
   */
  run(ref: string, op: string, command: Command, signal: AbortSignal): Promise<CommandResult>;
  stop(ref: string, op: string, signal: AbortSignal): Promise<void>;
  read(ref: string, path: string, signal: AbortSignal): Promise<Uint8Array>;
  /** Like a command, a write with the same `op` happens once. */
  write(ref: string, op: string, path: string, data: Uint8Array, signal: AbortSignal): Promise<void>;
  /** Stop everything in the sandbox and remove it. An unknown reference is fine. */
  destroy(ref: string, signal: AbortSignal): Promise<void>;
  /** Hints, so that a provider can connect early and let go early. */
  prepare?(): void;
  release?(): void;
}

export type SandboxStatus = "available" | "unavailable" | "unknown";
export type Command = { readonly command: string; readonly cwd?: string; readonly timeoutMs: number };
/** `stopped` says why a command did not end by itself. */
export type CommandResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stopped?: "timeout" | "memory" | "output" | "lost";
};

/** A group of equal sandboxes. `about` is shown to the model. */
export type Pool = { readonly provider: SandboxProvider; readonly about: string; readonly max: number };

import type { Command, CommandResult, SandboxProvider, SandboxStatus } from "@skymote/sandbox";
import type { Shape } from "./keeper.ts";
export { debian, DEBIAN, download, GITHUB, NPM } from "./downloads.ts";
export { Keeper, type Shape, Told } from "./keeper.ts";
export { Toolbox } from "./toolbox.ts";

/** What went wrong comes as a value, because an error that leaves an object says nothing. What is thrown can be tried again. */
export type Said<T> = { readonly value: T } | { readonly problem: string };
/** The object that has the container. */
export interface Remote {
  open(shape: Shape): Promise<Said<void>>;
  status(): Promise<Said<SandboxStatus>>;
  run(op: string, command: Command, ms: number): Promise<Said<CommandResult | undefined>>;
  stop(op: string): Promise<Said<void>>;
  read(path: string): Promise<Said<Uint8Array>>;
  write(op: string, path: string, data: Uint8Array): Promise<Said<void>>;
  destroy(): Promise<Said<void>>;
}
/** One question lasts at most so long, so that a command nobody waits for any more is noticed. */
const WAIT_MS = 20_000, ATTEMPTS = 6;

/** Sandboxes in Cloudflare Containers. */
export function containers(at: (key: string) => Remote, shape: Shape, waitMs = WAIT_MS): SandboxProvider {
  /** An object can be restarted at any time, for example by a new release. Every call may be repeated. */
  async function call<T>(key: string, signal: AbortSignal, work: (box: Remote) => Promise<Said<T>>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      let said: Said<T>;
      try { said = await until(signal, work(at(key))); } catch (error) {
        signal.throwIfAborted();
        if (attempt === ATTEMPTS) throw new Error("The container is not reachable", { cause: error });
        await pause(200 * 2 ** attempt, signal);
        continue;
      }
      if ("problem" in said) throw new Error(said.problem);
      return said.value;
    }
  }
  return {
    kind: "container",
    async open(key, signal) { await call(key, signal, (box) => box.open(shape)); return key; },
    status: (key, signal) => call(key, signal, (box) => box.status()),
    async run(key, op, command, signal) { for (;;) { const result = await call(key, signal, (box) => box.run(op, command, waitMs)); if (result) return result; } },
    stop: (key, op, signal) => call(key, signal, (box) => box.stop(op)),
    read: (key, path, signal) => call(key, signal, (box) => box.read(path)),
    write: (key, op, path, data, signal) => call(key, signal, (box) => box.write(op, path, data)),
    destroy: (key, signal) => call(key, signal, (box) => box.destroy()),
  };
}
function until<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => { stop = () => reject(signal.reason); signal.addEventListener("abort", stop, { once: true }); });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", stop));
}
async function pause(ms: number, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await until(signal, new Promise<void>((r) => { timer = setTimeout(r, ms); })); } finally { clearTimeout(timer); }
}

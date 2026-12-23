import type { CommandResult, SandboxProvider } from "@skymote/sandbox";
import { withDeadline } from "@skymote/sandbox";

export type RunnerOptions = {
  /** A Workers VPC binding, or anything else with `fetch` that leads to the runner. */
  readonly service: { fetch(url: string, init: RequestInit): Promise<Response> };
  /** A new or cached identity token. It lives for minutes. */
  readonly token: () => Promise<string>;
  readonly retries?: number;
};
type Waiting = { key: string; op: string; resolve(result: CommandResult): void; reject(error: unknown): void };
type Ended = { key: string; op: string; done?: CommandResult; error?: string };

/** The runner has answered: asking again would not help. */
class Refused extends Error {}
const REQUEST_MS = 40_000;
const nameOf = (w: { key: string; op: string }) => JSON.stringify([w.key, w.op]);

/**
 * Sandboxes on a machine of ours that runs `skymote-runner`. The connection may fail at any time, so every request is
 * one that can be sent again. All running commands share one waiting request.
 */
export function runner(options: RunnerOptions): SandboxProvider {
  const waiting = new Map<string, Waiting>(), retries = options.retries ?? 5;
  let asking: AbortController | undefined, looping = false;

  async function once(path: string, body: unknown, signal: AbortSignal | undefined, ms: number): Promise<any> {
    return withDeadline(ms, signal, "The machine", async (s) => {
      const response = await options.service.fetch(`http://runner/${path}`, { method: "POST", signal: s, headers: { "content-type": "application/json", authorization: `Bearer ${await options.token()}` }, body: JSON.stringify(body) });
      const text = await response.text();
      let value: any;
      try { value = JSON.parse(text); } catch { throw new Error(`The machine is not reachable (${response.status})`); } // an error page of the connection
      if (!response.ok) throw typeof value?.error === "string" ? new Refused(value.error) : new Error(`The machine is not reachable (${response.status})`);
      return value;
    });
  }
  async function request(path: string, body: unknown, signal?: AbortSignal): Promise<any> {
    for (let i = 0; ; i++) {
      try { return await once(path, body, signal, REQUEST_MS); } catch (error) {
        if (error instanceof Refused || signal?.aborted || i >= retries) throw error;
        await pause(200 * 2 ** i, signal);
      }
    }
  }

  async function loop() {
    if (looping) return;
    looping = true;
    let failures = 0;
    while (waiting.size) {
      const own = asking = new AbortController();
      try {
        const { ended } = await once("wait", { ops: [...waiting.values()].map(({ key, op }) => ({ key, op })) }, own.signal, REQUEST_MS) as { ended: Ended[] };
        failures = 0;
        for (const end of ended) {
          const one = waiting.get(nameOf(end));
          waiting.delete(nameOf(end));
          if (end.done) one?.resolve(end.done); else one?.reject(new Error(end.error ?? "The command failed"));
        }
      } catch (error) {
        if (own.signal.aborted) continue; // the list of commands has changed
        if (error instanceof Refused || ++failures > 8) { const all = [...waiting.values()]; waiting.clear(); for (const one of all) one.reject(error); break; }
        await pause(Math.min(250 * 2 ** failures, 10_000));
      }
    }
    looping = false;
  }

  return {
    kind: "runner",
    async open(key, signal) { await request("open", { key }, signal); return key; },
    async status(key, signal) { return (await once("status", { key }, signal, REQUEST_MS)).exists ? "available" : "unavailable"; },
    async run(key, op, command, signal) {
      const { done } = await request("run", { key, op, ...command }, signal) as { done: CommandResult | null };
      if (done) return done;
      const one = { key, op }, name = nameOf(one);
      let onAbort!: () => void;
      try {
        return await new Promise<CommandResult>((resolve, reject) => {
          signal.throwIfAborted();
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
          const before = waiting.get(name);
          waiting.set(name, { ...one, resolve: (r) => { before?.resolve(r); resolve(r); }, reject: (e) => { before?.reject(e); reject(e); } });
          asking?.abort();
          void loop();
        });
      } finally {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted && waiting.delete(name)) asking?.abort();
      }
    },
    async stop(key, op, signal) { await request("stop", { key, op }, signal); },
    async read(key, path, signal) { return Uint8Array.from(atob((await request("read", { key, path }, signal)).data), (c) => c.charCodeAt(0)); },
    async write(key, path, data, signal) {
      let text = "";
      for (let i = 0; i < data.length; i += 0x8000) text += String.fromCharCode(...data.subarray(i, i + 0x8000));
      await request("write", { key, path, data: btoa(text) }, signal);
    },
    async destroy(key, signal) { await request("destroy", { key }, signal); },
  };
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const end = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }, onAbort = () => { end(); reject(signal!.reason); };
    const timer = setTimeout(() => { end(); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

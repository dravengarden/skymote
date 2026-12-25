import { withDeadline, type CallId, type Store } from "@skymote/sandbox";
import { bytes, type Server, type Tool } from "./definitions.ts";
import type { Code, Reply } from "./host.ts";

export const SQL = {
  create: "CREATE TABLE IF NOT EXISTS connection_calls (script TEXT, call TEXT, server TEXT, tool TEXT, digest TEXT, started INTEGER, ended INTEGER, bytes INTEGER, outcome TEXT, skipped INTEGER, PRIMARY KEY(script, call))",
  old: "SELECT digest FROM connection_calls WHERE script=? AND call=?",
  count: "SELECT count(*) AS n FROM connection_calls WHERE script=?",
  add: "INSERT INTO connection_calls (script,call,server,tool,digest,started) VALUES (?,?,?,?,?,?)",
  end: "UPDATE connection_calls SET ended=?, bytes=?, outcome=?, skipped=? WHERE script=? AND call=?",
};
export type Result = { code: Code } | { value: unknown; skipped: number };
type Send = (server: Server, tool: Tool, args: unknown, signal: AbortSignal) => Promise<Reply>;

/** Two places per session, including across a change of client. Only admission survives a restart. */
export class Calls {
  #running = 0;
  #waiting = new Set<() => void>();
  #stop = new AbortController();
  #store: Store;
  #send: Send;
  constructor(store: Store, send: Send) {
    this.#store = store;
    this.#send = send;
    store.sql.exec(SQL.create);
  }
  resume() { if (this.#stop.signal.aborted) this.#stop = new AbortController(); }
  stop(acceptMore = true) {
    const old = this.#stop;
    if (acceptMore) this.#stop = new AbortController();
    old.abort();
  }

  async #place(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.#running < 2) { this.#running++; return; }
    await new Promise<void>((resolve, reject) => {
      const ready = () => { signal.removeEventListener("abort", cancel); resolve(); };
      const cancel = () => { this.#waiting.delete(ready); reject(); };
      this.#waiting.add(ready);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  async run(server: Server, tool: Tool, args: unknown, at: CallId, parent: AbortSignal | undefined, read: (value: Record<string, any>) => Result): Promise<Result> {
    const { script, call } = at, sql = this.#store.sql;
    const signal = parent ? AbortSignal.any([parent, this.#stop.signal]) : this.#stop.signal;
    const data = new TextEncoder().encode(JSON.stringify(args));
    if (data.length > 64 * 1024) return { code: "too_large" };
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), b => b.toString(16).padStart(2, "0")).join("");
    if (signal.aborted) return { code: "unreachable" };
    const old = sql.exec(SQL.old, script, call).toArray()[0];
    if (old && old.digest !== digest) return { code: "bad_arguments" };
    if (!old) {
      if (Number(sql.exec(SQL.count, script).toArray()[0]!.n) >= 100) return { code: "limit" };
      sql.exec(SQL.add, script, call, server.name, tool.name, digest, Date.now());
    }
    let result: Result, size = 0;
    try {
      const reply = await withDeadline(30_000, signal, "host", async (s) => {
        await this.#place(s);
        // A cancelled RPC may settle much later. Give its place back on the first of the two events.
        let held = true;
        const release = () => {
          if (!held) return;
          held = false;
          const next = this.#waiting.values().next().value;
          if (next) { this.#waiting.delete(next); next(); } else this.#running--;
        };
        s.addEventListener("abort", release, { once: true });
        try { s.throwIfAborted(); return await this.#send(server, tool, args, s); }
        finally { s.removeEventListener("abort", release); release(); }
      });
      if ("code" in reply) result = reply;
      else { size = bytes(reply.value); result = read(reply.value); }
    } catch { result = { code: signal.aborted ? "unreachable" : "timeout" }; }
    sql.exec(SQL.end, Date.now(), size, "code" in result ? result.code : "ok", "skipped" in result ? result.skipped : 0, script, call);
    return result;
  }
}

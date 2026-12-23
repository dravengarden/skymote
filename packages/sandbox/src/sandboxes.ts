import { withDeadline } from "./deadline.ts";
import type { CommandResult, Pool, SandboxStatus } from "./provider.ts";

/** The part of a Durable Object's storage that is used here. */
export type Store = {
  readonly sql: { exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] } };
  transactionSync<T>(work: () => T): T;
};
export type SandboxFunction = "list" | "create" | "exec" | "read" | "write" | "install" | "destroy";
export type PolicyRequest = { readonly principal: string; readonly fn: SandboxFunction; readonly pool?: string; readonly id?: string };
/** Asked at every call, so a revocation takes effect at the next one. */
export type Policy = (request: PolicyRequest) => boolean | Promise<boolean>;
/** Which script call this is. Both ids stay the same when the call is repeated after a restart. */
export type CallId = { readonly script: string; readonly call: string };

export const LIMITS = {
  callsPerScript: 100, callsAtOnce: 10,
  commandMs: 120_000, commandMaxMs: 600_000,
  /** Added to a command's own time before we stop waiting for the provider. */
  graceMs: 30_000,
  requestMs: 60_000, statusMs: 5_000,
  returnedChars: 64 * 1024, fileBytes: 256 * 1024,
  installFiles: 100, installBytes: 2 * 1024 * 1024,
};
export type Limits = typeof LIMITS;

/** Every statement of this module. A test checks that none of them scans a table. */
export const SQL = {
  addCall: "INSERT INTO calls (script, call, fn, sandbox, detail, started_at) VALUES (?, ?, ?, ?, ?, ?)",
  findCall: "SELECT outcome FROM calls WHERE script = ? AND call = ?",
  countCalls: "SELECT count(*) AS total, count(*) - count(ended_at) AS running FROM calls WHERE script = ?",
  endCall: "UPDATE calls SET ended_at = ?, outcome = ? WHERE script = ? AND call = ? AND ended_at IS NULL",
  openCommands: "SELECT call, sandbox FROM calls WHERE script = ? AND ended_at IS NULL AND fn = 'exec'",
  endScript: "UPDATE calls SET ended_at = ?, outcome = 'abandoned' WHERE script = ? AND ended_at IS NULL",
  addSandbox: "INSERT INTO sandboxes (id, pool, key, created_at) VALUES (?, ?, ?, ?)",
  readySandbox: "UPDATE sandboxes SET ref = ? WHERE id = ? AND key = ?",
  findSandbox: "SELECT id, pool, key, ref FROM sandboxes WHERE id = ?",
  removeSandbox: "DELETE FROM sandboxes WHERE id = ? AND key = ?",
} as const;
/** The whole `sandboxes` table is read on purpose: it never has more rows than the pools allow. */
export const SMALL_TABLE_SQL = { listSandboxes: "SELECT id, pool, key, ref FROM sandboxes ORDER BY id" } as const;
export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS calls (
    script TEXT NOT NULL, call TEXT NOT NULL, fn TEXT NOT NULL, sandbox TEXT, detail TEXT,
    started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT, PRIMARY KEY (script, call)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS sandboxes (
    id TEXT PRIMARY KEY, pool TEXT NOT NULL, key TEXT NOT NULL, ref TEXT, created_at INTEGER NOT NULL) WITHOUT ROWID;`;

type Row = { id: string; pool: string; key: string; ref: string | null };

/**
 * The only way to a provider. Every call asks the policy, counts against the quota, is recorded, has a deadline, and
 * can be repeated after a restart.
 */
export class Sandboxes {
  readonly #store: Store; readonly #pools: Readonly<Record<string, Pool>>; readonly #principal: string; readonly #policy: Policy;
  readonly #limits: Limits; readonly #now: () => number;
  #waiting: (() => void)[] = [];

  constructor(options: { store: Store; pools: Readonly<Record<string, Pool>>; principal: string; policy?: Policy; limits?: Partial<Limits>; now?: () => number }) {
    this.#store = options.store; this.#pools = options.pools; this.#principal = options.principal;
    this.#policy = options.policy ?? (() => true); this.#limits = { ...LIMITS, ...options.limits }; this.#now = options.now ?? Date.now;
    this.#store.sql.exec(SCHEMA);
  }

  list(at: CallId, signal?: AbortSignal) {
    return this.#call(at, { fn: "list" }, signal, async () => {
      const rows = this.#rows();
      const sandboxes = await Promise.all(rows.map(async (row) => {
        const pool = this.#pools[row.pool];
        let status: SandboxStatus = "unavailable";
        if (pool && row.ref !== null) status = await withDeadline(this.#limits.statusMs, signal, row.pool, (s) => pool.provider.status(row.ref!, s)).catch(() => "unknown" as const);
        signal?.throwIfAborted();
        return { id: row.id, from: row.pool, status };
      }));
      const pools = Object.entries(this.#pools).map(([from, pool]) => ({ from, about: pool.about, free: Math.max(0, pool.max - rows.filter((r) => r.pool === from).length) }));
      return { sandboxes, pools };
    });
  }

  create(at: CallId, args: { id: string; from?: string }, signal?: AbortSignal) {
    const from = args.from ?? Object.keys(this.#pools)[0];
    return this.#call(at, { fn: "create", id: args.id, pool: from }, signal, async () => {
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(args.id)) throw new Error("A sandbox id has 1 to 40 characters: a-z, 0-9 and -");
      const pool = from === undefined ? undefined : this.#pools[from];
      if (from === undefined || !pool) throw new Error(`There is no pool "${from ?? ""}". Pools: ${Object.keys(this.#pools).join(", ") || "none"}`);
      // The place is taken before the provider is asked, so parallel calls cannot exceed the pool.
      const key = this.#store.transactionSync(() => {
        const rows = this.#rows(), old = rows.find((r) => r.id === args.id);
        if (old) { if (old.pool !== from) throw new Error(`"${args.id}" already exists in pool "${old.pool}"`); return old.key; }
        if (rows.filter((r) => r.pool === from).length >= pool.max) throw new Error(`Pool "${from}" is full: at most ${pool.max} sandboxes per session. Destroy one first.`);
        const fresh = crypto.randomUUID();
        this.#run(SQL.addSandbox, args.id, from, fresh, this.#now());
        return fresh;
      });
      const ref = await withDeadline(this.#limits.requestMs, signal, from, (s) => pool.provider.open(key, s));
      this.#run(SQL.readySandbox, ref, args.id, key);
      return { id: args.id };
    });
  }

  async exec(at: CallId, args: { id: string; command: string; cwd?: string; timeoutMs?: number }, signal?: AbortSignal) {
    const timeoutMs = args.timeoutMs ?? this.#limits.commandMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > this.#limits.commandMaxMs) throw new Error(`timeout_ms must be between 1 and ${this.#limits.commandMaxMs}`);
    return this.#call(at, { fn: "exec", id: args.id, detail: args.command }, signal, async () => {
      const { pool, ref } = this.#find(args.id), op = opOf(at);
      try {
        const result = await withDeadline(timeoutMs + this.#limits.graceMs, signal, args.id, (s) =>
          pool.provider.run(ref, op, { command: args.command, timeoutMs, ...(args.cwd === undefined ? {} : { cwd: args.cwd }) }, s));
        return this.#shorten(result);
      } catch (error) {
        await this.#stop(pool, ref, op); // nobody waits for it any more
        throw error;
      }
    });
  }

  read(at: CallId, args: { id: string; path: string }, signal?: AbortSignal) {
    return this.#call(at, { fn: "read", id: args.id, detail: args.path }, signal, async () => {
      const { pool, ref } = this.#find(args.id);
      const data = await withDeadline(this.#limits.requestMs, signal, args.id, (s) => pool.provider.read(ref, args.path, s));
      this.#checkSize(args.path, data.byteLength);
      return new TextDecoder().decode(data);
    });
  }

  write(at: CallId, args: { id: string; path: string; content: string }, signal?: AbortSignal) {
    return this.#call(at, { fn: "write", id: args.id, detail: args.path }, signal, async () => {
      const { pool, ref } = this.#find(args.id), data = new TextEncoder().encode(args.content);
      this.#checkSize(args.path, data.byteLength);
      await withDeadline(this.#limits.requestMs, signal, args.id, (s) => pool.provider.write(ref, opOf(at), args.path, data, s));
      return { bytes: data.byteLength };
    });
  }

  /** Copy several files into directory `to` in one call, for example a skill. They may come from outside. */
  install(at: CallId, args: { id: string; to: string }, load: (signal: AbortSignal) => Promise<{ path: string; data: Uint8Array }[]>, signal?: AbortSignal) {
    return this.#call(at, { fn: "install", id: args.id, detail: args.to }, signal, async () => {
      const { pool, ref } = this.#find(args.id), { installFiles, installBytes } = this.#limits;
      const files = await withDeadline(this.#limits.requestMs, signal, args.id, async (s) => {
        const files = await load(s);
        if (files.length > installFiles || files.reduce((n, f) => n + f.data.byteLength, 0) > installBytes) throw new Error(`Too large: at most ${installFiles} files and ${installBytes} bytes`);
        for (const f of files) this.#checkSize(f.path, f.data.byteLength);
        const queue = [...files.entries()];
        let failed: { error: unknown } | undefined;
        // After a failure nothing new starts, and what is under way ends before the script hears of it.
        await Promise.all([1, 2, 3, 4].map(async () => {
          for (let next; !failed && !s.aborted && (next = queue.shift()); ) {
            const [i, f] = next;
            try { await pool.provider.write(ref, `${opOf(at)}/${i}`, `${args.to}/${f.path}`, f.data, s); } catch (error) { failed ??= { error }; }
          }
        }));
        if (failed) throw failed.error;
        s.throwIfAborted();
        return files;
      });
      return { path: args.to, files: files.map((f) => f.path) };
    });
  }

  destroy(at: CallId, args: { id: string }, signal?: AbortSignal) {
    return this.#call(at, { fn: "destroy", id: args.id }, signal, async () => {
      const row = this.#row(args.id);
      if (row) await this.#destroy(row, signal);
      return { id: args.id };
    });
  }

  /** A run begins: connect while the model thinks. Only to machines in use, or to the one that is used by default. */
  prepare() {
    const used = new Set(this.#rows().map((r) => r.pool));
    for (const name of used.size ? used : Object.keys(this.#pools).slice(0, 1)) this.#pools[name]?.provider.prepare?.();
  }
  /** A run has ended. */
  release() { for (const pool of Object.values(this.#pools)) pool.provider.release?.(); }

  /** A script ended: stop its commands that nobody waits for any more, also those of an earlier process. */
  async endScript(script: string): Promise<void> {
    const open = this.#rowsOf(SQL.openCommands, script) as { call: string; sandbox: string }[];
    this.#run(SQL.endScript, this.#now(), script);
    this.#wake();
    await Promise.all(open.map(async ({ call, sandbox }) => {
      const row = this.#row(sandbox), pool = row && this.#pools[row.pool];
      if (row?.ref && pool) await this.#stop(pool, row.ref, opOf({ script, call }));
    }));
  }

  /** The session is deleted. Returns the ids that could not be destroyed; the machine's own time limit removes those. */
  async destroyAll(): Promise<string[]> {
    const rows = this.#rows();
    const done = await Promise.allSettled(rows.map((row) => this.#destroy(row, undefined)));
    return rows.filter((_, i) => done[i]!.status === "rejected").map((row) => row.id);
  }

  /** The one checked path: policy, quota and slot, record, work, record of the result. */
  async #call<T>(at: CallId, about: { fn: SandboxFunction; id?: string; pool?: string; detail?: string }, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    const pool = about.pool ?? (about.id === undefined ? undefined : this.#row(about.id)?.pool);
    const allowed = await this.#policy({ principal: this.#principal, fn: about.fn, ...(pool === undefined ? {} : { pool }), ...(about.id === undefined ? {} : { id: about.id }) });
    if (!allowed) throw new Error(`Not allowed: ${about.fn}`);
    while (!this.#admit(at, about)) await this.#turn(signal);
    let outcome = "error";
    try {
      const value = await work();
      outcome = "ok";
      return value;
    } finally {
      this.#run(SQL.endCall, this.#now(), outcome, at.script, at.call);
      this.#wake();
    }
  }

  /**
   * Take one of the slots. A call that had started before a restart keeps its slot and is not counted twice. One that
   * had even ended may run again: its result was lost before Pi stored it, and the provider gives the same one.
   */
  #admit(at: CallId, about: { fn: SandboxFunction; id?: string; detail?: string }): boolean {
    return this.#store.transactionSync(() => {
      const known = this.#rowsOf(SQL.findCall, at.script, at.call)[0];
      if (known) { if (known["outcome"] === "abandoned") throw new Error("The script of this call has ended"); return true; }
      const { total, running } = this.#rowsOf(SQL.countCalls, at.script)[0] as { total: number; running: number };
      if (total >= this.#limits.callsPerScript) throw new Error(`This script used all ${this.#limits.callsPerScript} of its sandbox calls. Combine commands, or continue in another script.`);
      if (running >= this.#limits.callsAtOnce) return false;
      this.#run(SQL.addCall, at.script, at.call, about.fn, about.id ?? null, about.detail?.slice(0, 500) ?? null, this.#now());
      return true;
    });
  }

  #turn(signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const onAbort = () => { this.#waiting = this.#waiting.filter((w) => w !== wake); reject(signal!.reason); };
      const wake = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiting.push(wake);
    });
  }
  #wake() { const all = this.#waiting; this.#waiting = []; for (const wake of all) wake(); }

  async #destroy(row: Row, signal: AbortSignal | undefined) {
    const pool = this.#pools[row.pool];
    if (pool) await withDeadline(this.#limits.requestMs, signal, row.id, async (s) => pool.provider.destroy(row.ref ?? (await pool.provider.open(row.key, s)), s));
    this.#run(SQL.removeSandbox, row.id, row.key);
  }
  async #stop(pool: Pool, ref: string, op: string) {
    // Best effort: a provider also stops commands that nobody has asked about for a while.
    await withDeadline(this.#limits.statusMs, undefined, "stop", (s) => pool.provider.stop(ref, op, s)).catch(() => {});
  }
  #find(id: string) {
    const row = this.#row(id), pool = row && this.#pools[row.pool];
    if (!row || !pool || row.ref === null) throw new Error(`There is no sandbox "${id}". Create it first.`);
    return { pool, ref: row.ref };
  }
  #checkSize(path: string, bytes: number) {
    if (bytes > this.#limits.fileBytes) throw new Error(`${path} has ${bytes} bytes, more than the limit of ${this.#limits.fileBytes}. Work on it with commands inside the sandbox.`);
  }
  #shorten(result: CommandResult): CommandResult {
    const max = this.#limits.returnedChars, half = max / 2;
    const cut = (t: string) => t.length <= max ? t : `${t.slice(0, half)}\n[${t.length - max} characters left out. Write long output to a file and read the part you need.]\n${t.slice(-half)}`;
    return { ...result, stdout: cut(result.stdout), stderr: cut(result.stderr) };
  }
  #rowsOf(query: string, ...args: (string | number | null)[]) { return this.#store.sql.exec(query, ...args).toArray(); }
  #run(query: string, ...args: (string | number | null)[]) { this.#rowsOf(query, ...args); }
  #rows() { return this.#rowsOf(SMALL_TABLE_SQL.listSandboxes) as Row[]; }
  #row(id: string) { return this.#rowsOf(SQL.findSandbox, id)[0] as Row | undefined; }
}

const opOf = (at: CallId) => `${at.script}/${at.call}`;

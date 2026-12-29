import type { Command, CommandResult, SandboxStatus } from "@skymote/sandbox";

/** What a pool of the deployment says about its containers. */
export interface Shape { /** Its name in the settings, which decide about downloads at every request. */ readonly pool: string; readonly size: string; readonly downloads: boolean }
/** The part of a Durable Object's container that is used here. */
export type Machine = Pick<Container, "running" | "start" | "destroy" | "getTcpPort" | "snapshotContainer" | "setInactivityTimeout">;
export type Shelf = {
  readonly kv: { get<T>(key: string): T | undefined; put(key: string, value: unknown): void; delete(key: string): void; list<T>(options: { prefix: string }): Iterable<[string, T]> };
  sync(): Promise<void>; setAlarm(at: number): Promise<void>; deleteAll(): Promise<void>;
};
export interface Options {
  readonly machine: Machine; readonly storage: Shelf; readonly agent: string;
  /** The snapshot with the tools that every sandbox begins with. */
  base(): Promise<string>;
  /** That snapshot could not be started. */
  baseFailed(id: string): Promise<void>;
  /** Called before each start: what the container may reach. */
  connect(shape: Shape): Promise<void>;
  readonly limits?: Partial<typeof LIMITS>;
}
export const LIMITS = {
  /** Without use for so long, the files are saved and the container ends. */
  idleMs: 5 * 60_000,
  /** Cloudflare ends the container so long after this object fell asleep. Only for the case that saving did not happen. */
  asleepMs: 30 * 60_000,
  unusedMs: 24 * 3_600_000,
  readyMs: 45_000, saves: 3, port: 8080,
};
/** Something the script should hear. Everything else that is thrown can be tried again. */
export class Told extends Error {}

type Files =
  /** No container was started, or its files are in `snapshot`. */
  | { readonly at: "rest"; readonly snapshot?: string }
  /** They are only in the container. `used` is set before the first command or file, and `from` is what it was started with. */
  | { readonly at: "container"; readonly used: boolean; readonly from: string; readonly own: boolean };
type Op = { readonly started: true } | { readonly result: CommandResult };
/** A file is written, it is not known yet, or nobody can tell any more. */
type Write = "started" | "done" | "unknown";
const LOST: CommandResult = { exitCode: 137, stdout: "", stderr: "", stopped: "lost" };
const CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";

/**
 * One sandbox in one container. Every method may be repeated, also after this object was restarted in the middle: a command
 * is written down before it starts, and one that is written down is only looked for and never started again.
 */
export class Keeper {
  readonly #o: Options; readonly #limits: typeof LIMITS;
  #starting: Promise<void> | undefined; #saving: Promise<void> | undefined;
  readonly #launches = new Map<string, Promise<void>>();
  #active = 0; #awake = false;
  constructor(options: Options) {
    this.#o = options; this.#limits = { ...LIMITS, ...options.limits };
    // This object was asleep or restarted, and with it Cloudflare forgot the timeout. The container would end within seconds.
    if (options.machine.running && this.#kv.get("shape")) options.machine.setInactivityTimeout(this.#limits.asleepMs).catch((error: unknown) => console.error("a container could not be kept", error));
  }

  get #kv() { return this.#o.storage.kv; }
  get #files(): Files { return this.#kv.get<Files>("files") ?? { at: "rest" }; }
  #shape(): Shape { const shape = this.#kv.get<Shape>("shape"); if (!shape) throw new Told("The sandbox does not exist any more: it was destroyed, or not used for 24 hours. Create a new one."); return shape; }
  get #gone() { const files = this.#files; return files.at === "container" && files.used && !this.#o.machine.running && !this.#starting; }

  async open(shape: Shape): Promise<void> {
    if (this.#kv.get("ending")) this.#shape();
    if (this.#kv.get("shape")) return;
    this.#kv.put("shape", shape); this.#kv.put("lastUse", Date.now());
    await this.#o.storage.setAlarm(Date.now() + this.#limits.unusedMs);
  }
  status(): SandboxStatus { return this.#kv.get("shape") && !this.#gone ? "available" : "unavailable"; }

  /** Start the command or find it, and wait for `ms`. Nothing is returned if it still runs then. */
  run(op: string, command: Command, ms: number): Promise<CommandResult | undefined> {
    return this.#use(async () => {
      const key = `op/${op}`;
      for (;;) {
        const known = this.#kv.get<Op>(key);
        if (known && "result" in known) return known.result;
        const launch = this.#launches.get(op);
        if (launch) { await launch; break; }
        if (known) break;
        const mine = this.#launch(op, key, command).finally(() => this.#launches.delete(op));
        this.#launches.set(op, mine);
        await mine;
      }
      const known = this.#kv.get<Op>(key);
      if (known && "result" in known) return known.result; // it was stopped before it began
      if (!this.#o.machine.running) return this.#end(key, LOST);
      let said: { result?: CommandResult; unknown?: true };
      try { said = await this.#json(`/wait?op=${encodeURIComponent(op)}&ms=${ms}`); }
      catch (error) { if (!this.#o.machine.running) return this.#end(key, LOST); throw error; }
      if (said.unknown) return this.#end(key, LOST);
      return said.result && this.#end(key, checked(said.result));
    });
  }
  async #launch(op: string, key: string, command: Command) {
    await this.#ready();
    if (this.#kv.get(key)) return;
    this.#kv.put(key, { started: true } satisfies Op);
    await this.#touchFiles();
    await this.#json("/start", { method: "POST", body: JSON.stringify({ op, ...command }) });
  }
  #end(key: string, result: CommandResult) { if (this.#kv.get("shape")) this.#kv.put(key, { result } satisfies Op); return result; }

  async stop(op: string): Promise<void> {
    if (!this.#kv.get("shape")) return;
    await this.#launches.get(op)?.catch(() => {});
    const key = `op/${op}`, known = this.#kv.get<Op>(key);
    if (known && "result" in known) return;
    // It may still arrive. Then it must not start.
    if (!known) { this.#end(key, { exitCode: 137, stdout: "", stderr: "" }); return; }
    if (this.#o.machine.running) await this.#json(`/stop?op=${encodeURIComponent(op)}`);
  }
  read(path: string): Promise<Uint8Array> {
    return this.#use(async () => { await this.#ready(); return new Uint8Array(await (await this.#ask(`/read?path=${encodeURIComponent(path)}`)).arrayBuffer()); });
  }
  write(op: string, path: string, data: Uint8Array): Promise<void> {
    return this.#use(async () => {
      const key = `write/${op}`;
      if (this.#kv.get<Write>(key) === "done") return;
      await this.#ready();
      if (this.#kv.get<Write>(key) === "done") return;
      if (this.#kv.get<Write>(key) === "unknown") throw new Told(`It is not known whether ${path} was written. Read it, and write it again if needed.`);
      this.#kv.put(key, "started" satisfies Write);
      await this.#touchFiles();
      await this.#json(`/write?op=${encodeURIComponent(op)}&path=${encodeURIComponent(path)}`, { method: "POST", body: data as Uint8Array<ArrayBuffer> });
      if (this.#kv.get("shape")) this.#kv.put(key, "done" satisfies Write);
    });
  }
  /** Files that Cloudflare keeps as snapshots end 30 days after their last use. An object cannot delete them. */
  async destroy(): Promise<void> {
    // Until the container has ended, something has to remember that it must.
    this.#kv.put("ending", true); this.#kv.delete("shape");
    await this.#o.storage.setAlarm(Date.now() + this.#limits.idleMs); await this.#o.storage.sync();
    await this.#starting?.catch(() => {}); await this.#saving?.catch(() => {});
    if (this.#o.machine.running) await this.#o.machine.destroy();
    await this.#o.storage.deleteAll();
  }

  async alarm(): Promise<void> {
    if (this.#kv.get("ending")) return this.destroy();
    if (!this.#kv.get("shape")) return;
    const { machine, storage } = this.#o, { idleMs, unusedMs } = this.#limits, later = (ms: number) => storage.setAlarm(Date.now() + ms);
    const quiet = () => (this.#active ? 0 : Date.now() - (this.#kv.get<number>("lastUse") ?? 0));
    if (!machine.running && !this.#active) return quiet() >= unusedMs ? this.destroy() : later(unusedMs - quiet());
    if (quiet() < idleMs) return later(idleMs - quiet());
    let running: number;
    try { ({ running } = await this.#json<{ running: number }>("/ready")); await this.#settle(); } catch (error) {
      if (!this.#failedOften()) { await later(idleMs); throw error; }
      running = 0; // it will not answer any more, but its files can still be saved
      // Written again in another container, these could undo a later change.
      for (const [key, state] of [...this.#kv.list<Write>({ prefix: "write/" })]) if (state === "started") this.#kv.put(key, "unknown" satisfies Write);
    }
    if (running) return later(idleMs);
    if (quiet() < idleMs) return later(idleMs - quiet());
    await (this.#saving ??= this.#save().finally(() => { this.#saving = undefined; }));
  }
  /** Counted in the storage, because every alarm can find a new object. */
  #failedOften() { const failures = (this.#kv.get<number>("failures") ?? 0) + 1; this.#kv.put("failures", failures); return failures >= this.#limits.saves; }
  /** What this object did not hear, because it was restarted, only the agent knows. It ends with the container. */
  async #settle() {
    for (const [key, op] of [...this.#kv.list<Op>({ prefix: "op/" })]) if ("started" in op) {
      const { result, unknown } = await this.#json<{ result?: CommandResult; unknown?: true }>(`/wait?op=${encodeURIComponent(key.slice(3))}&ms=0`);
      if (unknown || result) this.#end(key, result ? checked(result) : LOST);
    }
    for (const [key, state] of [...this.#kv.list<Write>({ prefix: "write/" })]) if (state === "started") {
      const { written } = await this.#json<{ written: boolean }>(`/written?op=${encodeURIComponent(key.slice(6))}`);
      if (!this.#kv.get("shape")) return;
      if (written) this.#kv.put(key, "done" satisfies Write); else this.#kv.delete(key);
    }
  }
  /** Keep the files, and end the container. */
  async #save() {
    const { machine, storage } = this.#o, files = this.#files;
    let rest: Files = files.at === "rest" ? files : { at: "rest" };
    if (files.at === "container" && files.used) {
      try { rest = { at: "rest", snapshot: (await machine.snapshotContainer({ name: "skymote" })).id }; } catch (error) {
        // It goes on, so nothing is lost yet. But it must not run for ever.
        if (!this.#failedOften()) { await storage.setAlarm(Date.now() + this.#limits.idleMs); throw error; }
        rest = files;
      }
    } else if (files.at === "container" && files.own) rest = { at: "rest", snapshot: files.from };
    if (!this.#kv.get("shape")) return;
    this.#kv.put("files", rest); this.#kv.delete("failures");
    await storage.sync();
    await machine.destroy();
    await storage.setAlarm(Date.now() + this.#limits.unusedMs);
  }

  async #use<T>(work: () => Promise<T>): Promise<T> {
    this.#shape();
    this.#active++;
    try { await this.#saving?.catch(() => {}); return await work(); } finally { this.#active--; if (this.#kv.get("shape")) this.#kv.put("lastUse", Date.now()); } // stored, because this object sleeps before the container does
  }
  #ready(): Promise<void> { return (this.#starting ??= this.#wake().finally(() => { this.#starting = undefined; })); }
  async #wake() {
    const { machine, storage } = this.#o, { idleMs, asleepMs, readyMs, port } = this.#limits, shape = this.#shape();
    // Its files were saved, and only the end of the container is missing. What is changed in it now would not be noticed.
    if (machine.running && this.#files.at === "rest") await machine.destroy();
    if (machine.running) {
      if (!this.#awake) { await this.#o.connect(shape); await machine.setInactivityTimeout(asleepMs); await this.#answers(readyMs); this.#awake = true; }
      return;
    }
    const files = this.#files;
    if (files.at === "container" && files.used) throw new Told("The files of this sandbox are lost: Cloudflare ended its container before they were saved. Destroy it and create it again.");
    const own = files.at === "container" ? files.own : files.snapshot !== undefined, from = files.at === "container" && files.own ? files.from : files.at === "rest" && files.snapshot ? files.snapshot : await this.#o.base();
    this.#shape(); // it can be destroyed while this waits
    this.#kv.put("files", { at: "container", used: false, from, own } satisfies Files);
    await storage.setAlarm(Date.now() + idleMs);
    await storage.sync();
    await this.#o.connect(shape);
    this.#shape();
    try {
      machine.start({ containerSnapshot: { id: from }, instance: shape.size as "basic", enableInternet: false, entrypoint: ["node", "-e", this.#o.agent],
        env: { SKYMOTE_PORT: String(port), ...(shape.downloads ? { NODE_EXTRA_CA_CERTS: CA, GIT_SSL_CAINFO: CA } : {}) } });
      await machine.setInactivityTimeout(asleepMs);
      await this.#answers(readyMs);
    } catch (error) {
      if (machine.running) await machine.destroy().catch(() => {});
      if (!own) await this.#o.baseFailed(from);
      throw error;
    }
    this.#awake = true;
  }
  /** Written down before anything can change a file. */
  async #touchFiles() {
    const files = this.#files;
    if (files.at === "container" && !files.used) this.#kv.put("files", { ...files, used: true } satisfies Files);
    await this.#o.storage.sync();
  }
  async #answers(ms: number) {
    for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 100))) {
      try { await this.#json("/ready"); return; } catch (error) { if (Date.now() > end || !this.#o.machine.running) throw error; }
    }
  }
  async #ask(at: string, init: RequestInit = {}): Promise<Response> {
    const answer = await this.#o.machine.getTcpPort(this.#limits.port).fetch(`http://sandbox${at}`, init);
    if (answer.ok) return answer;
    const why = (await answer.text()).slice(0, 500);
    throw answer.status === 422 ? new Told(why) : new Error(`The container answered with ${answer.status}`);
  }
  async #json<T>(at: string, init?: RequestInit): Promise<T> { return (await this.#ask(at, init)).json(); }
}

/** The answer comes from where hostile programs run. */
function checked(r: CommandResult): CommandResult {
  const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 100_000) : ""), stopped = (["timeout", "memory", "output", "lost"] as const).find((why) => why === r.stopped);
  return { exitCode: Number.isInteger(r.exitCode) ? r.exitCode : 1, stdout: text(r.stdout), stderr: text(r.stderr), ...(stopped ? { stopped } : {}) };
}

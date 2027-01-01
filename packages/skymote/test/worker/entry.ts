// The real Session and Directory with a scripted model, small limits and crashes on request. Never deployed.
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Provider } from "@earendil-works/pi-ai/models";
import { withDeadline, type Pool, type SandboxProvider } from "@skymote/sandbox";
import { memoryProvider } from "@skymote/sandbox/memory";
import { Access as RealAccess } from "../../src/access.ts";
import { Connection as RealConnection } from "../../src/acp/connection.ts";
import { HOUR_MS, Spending } from "../../src/budget.ts";
import { Directory as RealDirectory } from "../../src/directory.ts";
import { Treasury as RealTreasury } from "../../src/treasury.ts";
import type { Env } from "../../src/env.ts";
import { Session as RealSession, SESSION_LIMITS } from "../../src/session.ts";
import { fn, functions, type Call } from "../../src/functions.ts";
import type { Part, PartExtension, PartSession } from "../../src/part.ts";
import { sandbox } from "../../src/tools.ts";
import worker from "../../src/index.ts";
export { Box } from "../../src/index.ts";

// Like a real machine it survives a restart of the objects. Only plain data is shared: workerd forbids sharing promises.
const boxes = memoryProvider(), started = new Map<string, number>(), stopped = new Set<string>(); let crashOnDestroy = "", directoryLimits: Record<string, number> = {}, budgets: unknown;
const machine: SandboxProvider = { ...boxes,
  async run(ref, id, command, signal) {
    const op = `${ref} ${id}`;
    const [, seconds, rest] = command.command.match(/^sleep (\S+)(?: && (.*))?$/) ?? [];
    if (!started.has(op)) started.set(op, Date.now());
    if (seconds) while (Date.now() < started.get(op)! + Number(seconds) * 1000) { signal.throwIfAborted(); if (stopped.has(op)) return { exitCode: 143, stdout: "", stderr: "" }; await new Promise((r) => setTimeout(r, 50)); }
    return boxes.run(ref, crypto.randomUUID(), { ...command, command: seconds ? rest ?? "" : command.command }, signal);
  },
  async stop(ref, op) { stopped.add(`${ref} ${op}`); } };

const shopCalls = new Map<string, string[]>();
async function work(key: string, ms: number, { id, signal }: Call) {
  const ids = [...shopCalls.get(key) ?? [], id]; shopCalls.set(key, ids);
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) signal.throwIfAborted();
  return { id, times: ids.length, at: new Date(0) };
}

export class Session extends RealSession {
  protected override get limits() { return { ...SESSION_LIMITS, turns: 5, ...(this.ctx.id.name!.includes("~silent/") ? { signMs: 1500 } : {}) }; }
  /** As if it had been set while sessions were kept longer. */
  expiryIn(days: number) { this.ctx.storage.sql.exec("UPDATE cf_agents_jobs SET time = ? WHERE id = 'expire'", Date.now() + days * 86_400_000); }
  expiresIn() { return (Number(this.ctx.storage.sql.exec("SELECT time FROM cf_agents_jobs WHERE id = 'expire'").toArray()[0]!["time"]) - Date.now()) / 86_400_000; }
  /** As if another release had another model. */
  nextModel(id: string) { this.ctx.storage.kv.put("testModel", id); }
  protected override model() { return { provider: "faux", id: this.ctx.storage.kv.get<string>("testModel") ?? "scripted" }; }
  protected override provider(): Provider {
    const faux = fauxProvider({ provider: "faux", models: [{ id: "scripted" }, { id: "newer" }] });
    // "RUN\n<code>" calls the tool once and answers with its result; "LOOP" calls it for ever; "TOOLS" lists what is offered, "PROMPT" the system prompt.
    faux.setResponses(Array.from({ length: 2000 }, () => (context, _options, _state, model) => {
      const messages = context.messages, last = messages.findLast((m) => m.role === "user" || m.role === "toolResult")!, user = messages.findLast((m) => m.role === "user")!;
      const read = (m: typeof last) => typeof m.content === "string" ? m.content : m.content.map((b) => b.type === "text" ? b.text : "").join("");
      const call = (code: string) => fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
      if (last.role === "user" && /summar/i.test(read(last)) && !read(last).startsWith("RUN")) return fauxAssistantMessage([fauxText("SHORT VERSION")]);
      if (read(last).startsWith("CONTEXT")) return fauxAssistantMessage([fauxText(JSON.stringify({ chars: messages.reduce((n, m) => n + JSON.stringify(m.content).length, 0), short: messages.some((m) => JSON.stringify(m.content).includes("SHORT VERSION")), first: messages.some((m) => JSON.stringify(m.content).includes("FIRST")), tools: messages.flatMap((m) => "toolsAdded" in m ? (m.toolsAdded ?? []).map((t) => t.name) : []) }))]);
      if (read(last) === "FAIL") return fauxAssistantMessage([], { stopReason: "error", errorMessage: "the model is gone" });
      if (read(last) === "MODEL") return fauxAssistantMessage([fauxText(model.id)]);
      if (read(last) === "THINK") return fauxAssistantMessage([fauxThinking("hmm"), fauxText("thought")]);
      if (read(user) === "LOOP") return call("return 1");
      if (read(last) === "PROMPT") return fauxAssistantMessage([fauxText(messages.filter((m) => m.role === "system").map((m) => JSON.stringify(m)).join("\n"))]);
      if (read(last) === "TOOLS") return fauxAssistantMessage([fauxText(JSON.stringify(messages.flatMap((m) => "toolsAdded" in m ? (m.toolsAdded ?? []).map((t) => t.name) : [])))]);
      if (last.role === "user" && read(last).startsWith("RUN\n")) return call(read(last).slice(4));
      return fauxAssistantMessage([fauxText(read(last))]);
    }));
    return faux.provider;
  }
  protected override parts(): readonly Part[] {
    const name = this.ctx.id.name!, provider: SandboxProvider = { ...machine, destroy: async (ref, signal) => {
      if (crashOnDestroy === name) { crashOnDestroy = ""; this.ctx.abort("crash while sandboxes are destroyed"); }
      return machine.destroy(ref, signal);
    } };
    const boxes = super.parts().length && !name.includes("~noSandbox/") ? [sandbox({ pools: () => ({ memory: { provider, about: "test", max: 3 } satisfies Pool }) })] : [];
    // Each start of a function is counted, also over a restart of the object.
    const shop = functions("shop", "Orders of a shop.", {
      count: fn({ description: "Count, and take a moment.", input: { type: "object", properties: { key: { type: "string" }, ms: { type: "number" } }, required: ["key"] }, replay: "safe",
        run: ({ key, ms = 0 }, call) => work(key, ms, call) }),
      refund: fn({ description: "Cannot be repeated.", input: { type: "object", properties: { key: { type: "string" }, ms: { type: "number" } }, required: ["key"] }, run: ({ key, ms = 0 }, call) => work(key, ms, call) }),
      nothing: fn({ description: "Returns nothing.", run: () => undefined }),
      slow: fn({ description: "Never ends.", timeoutMs: 300, run: () => new Promise(() => {}) }),
    });
    const inRelease: Part = (session) => (shop as (s: PartSession) => PartExtension)({ ...session, env: { ...session.env, RELEASE: session.store.kv.get<string>("testRelease") ?? "r1" } });
    return [...boxes, inRelease, ({ store }) => ({ name: "test.part", onRun: () => store.kv.put("part", "ran"), onIdle: () => store.kv.put("part", "idle"), onDelete: async () => {
      if (this.#fail === "part") { this.#fail = ""; throw new Error("this part is not ready to go"); }
    } })];
  }
  release(name: string) { this.ctx.storage.kv.put("testRelease", name); }
  shopCalls(key: string) { return shopCalls.get(key) ?? []; }
  part() { return this.ctx.storage.kv.get("part") ?? null; }
  readonly #boot = crypto.randomUUID();
  boot() { return this.#boot; }
  // Failures on request. They are over after a restart.
  #fail = "";
  failAt(point: string) { this.#fail = point; }
  override async insert(...args: Parameters<RealSession["insert"]>) { if (this.#fail === "insert") throw new Error("insert fails"); if (this.#fail === "directory") { this.#fail = ""; await this.env.DIRECTORY.getByName(this.env.OWNER).page(args[0]); } if (this.#fail === "late") { await new Promise((r) => setTimeout(r, 2500)); return { refused: "refused late" }; } return super.insert(...args); }
  hasOffer() { return this.ctx.storage.kv.get("offered") !== undefined; }
  offeredClient() { return this.ctx.storage.kv.get<{ client: string }>("offered")?.client ?? ""; }
  protected override withdrawProvider(client?: string) {
    if (this.#fail === "withdraw") { this.#fail = ""; throw new Error("PRIVATE_WITHDRAW_MARK"); }
    super.withdrawProvider(client);
  }
  #closing?: PromiseWithResolvers<void>;
  closing() { return !!this.#closing; }
  releaseClose() { this.#closing?.resolve(); }
  override async close(client: string) {
    if (this.#fail === "lateClose") {
      this.#fail = "";
      const gate = this.#closing = Promise.withResolvers<void>();
      try { await withDeadline(5000, undefined, "test close", () => gate.promise); }
      finally { this.#closing = undefined; }
      throw new Error("close failed once");
    }
    return super.close(client);
  }
  override async cancel() {
    if (this.#fail === "cancel") { this.#fail = ""; throw new Error("cancel failed once"); }
    if (this.ctx.id.name!.includes("~slowCancel/")) await new Promise(r => setTimeout(r, 800));
    return super.cancel();
  }
  override async erase() {
    if (this.#fail === "erase") { this.#fail = ""; throw new Error("erase failed once"); }
    return super.erase();
  }
  subscribers() { return this.ctx.storage.kv.get("subscribers") ?? []; }
  holdTimer() { setTimeout(() => {}, 60_000); }
  restart() { setTimeout(() => this.ctx.abort("restart"), 0); }
  /** An alarm that was on its way during the deletion. */
  async lateAlarm() { await this.alarm(); }
  /** What is stored, without starting anything. */
  async stored() {
    const names = this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((r) => String(r["name"]));
    return { tables: names.filter((n) => !/^(_cf_|__miniflare)/.test(n)), alarm: await this.ctx.storage.getAlarm() };
  }
  started() { const refs = this.ctx.storage.sql.exec("SELECT ref FROM sandboxes").toArray().map((r) => String(r["ref"])); return [...started.keys()].filter((op) => refs.includes(op.split(" ")[0]!)); }
  records() { return this.ctx.storage.sql.exec("SELECT * FROM connection_calls").toArray(); }
  async calls() { return this.ctx.storage.sql.exec("SELECT * FROM calls").toArray(); }
}

export class Directory extends RealDirectory {
  #failLookup = false;
  failLookup() { this.#failLookup = true; }
  override get(id: string) {
    if (this.#failLookup) { this.#failLookup = false; throw new Error("lookup failed once"); }
    return super.get(id);
  }
  holdLookup() { return this.ctx.blockConcurrencyWhile(() => new Promise<void>(resolve => setTimeout(resolve, 1000))); }
  #crash = "";
  crashAt(point: string, session: string) { this.#crash = point; if (point === "sandboxes") crashOnDestroy = `${this.ctx.id.name}/${session}`; }
  protected override limits = directoryLimits;
  limit(limits: Record<string, number>) { directoryLimits = limits; setTimeout(() => this.ctx.abort("new limits"), 0); }
  protected override async erase(id: string) {
    await this.ctx.storage.sync(); // a crash before that would undo the mark, and the request would have failed
    if (this.#crash === "marked") this.ctx.abort("crash after the mark");
    if (this.#crash === "erased") { await this.env.SESSION.getByName(`${this.ctx.id.name}/${id}`).erase(); this.ctx.abort("crash before the row is removed"); }
    return super.erase(id);
  }
  /** As before `Treasury` existed. */
  spend(micros: number) { new Spending(this.ctx.storage, () => []).take([{ hour: Math.floor(Date.now() / HOUR_MS), micros }]); }
  /** What the alarm would do later. */
  async retryNow() { await this.alarm(); return { alarm: await this.ctx.storage.getAlarm(), rows: this.ctx.storage.sql.exec("SELECT id, state FROM sessions").toArray() }; }
  async age(id: string, ms: number) { this.ctx.storage.sql.exec("UPDATE sessions SET updated_at = updated_at - ? WHERE id = ?", ms, id); return this.expire(id); }
}

/** The newest one. A test opens them one after the other. */
let connection = "";
export class Connection extends RealConnection {
  readonly #boot = crypto.randomUUID();
  boot() { return this.#boot; }
  #disabled = false;
  disable() { this.#disabled = true; }
  protected override hostTools() { return this.#disabled ? undefined : super.hostTools(); }
  protected override recheckMs = 1500;
  // Defer the close callback so a revoked connection cannot rely on it for cleanup.
  #revoked = false;
  revoke() {
    this.#revoked = true;
    const socket = this.ctx.getWebSockets()[0]!, memory = socket.deserializeAttachment();
    memory.holder.grant.key = "removed";
    socket.serializeAttachment(memory);
  }
  override async webSocketClose(socket: WebSocket) { if (!this.#revoked) await super.webSocketClose(socket); }
  #failRead = false;
  failRead() { this.#failRead = true; }
  #stopEarly = false;
  stopEarly() { this.#stopEarly = true; }
  override hostCall(...args: Parameters<RealConnection["hostCall"]>) {
    if (this.#failRead) { this.#failRead = false; throw new Error("read failed once"); }
    const reply = super.hostCall(...args);
    if (this.#stopEarly) this.stopTool(args[0]);
    return reply;
  }
  #miss = false;
  miss() { this.#miss = true; }
  static #broken = false;
  break(broken: boolean) { Connection.#broken = broken; }
  #hold?: PromiseWithResolvers<void>;
  holdDelivery() { this.#hold = Promise.withResolvers<void>(); }
  releaseDelivery() { this.#hold?.resolve(); this.#hold = undefined; }
  override async deliver(...args: Parameters<RealConnection["deliver"]>) {
    if (this.#miss) return false;
    if (Connection.#broken) throw new Error("delivery fails");
    const held = this.#hold;
    if (held) await withDeadline(5000, undefined, "test delivery", () => held.promise);
    return super.deliver(...args);
  }
  override fetch(request: Request) { connection = this.ctx.id.name!; return super.fetch(request); }
  /** What a delivery to a client that left finds. */
  async stored() { return (await this.ctx.storage.list()).size; }
}

export class Treasury extends RealTreasury {
  protected override budgets() { return budgets ?? super.budgets(); }
  budget(value: unknown) { budgets = value ?? undefined; }
  restart(begun = true) { if (!begun) this.ctx.storage.kv.delete("begun"); setTimeout(() => this.ctx.abort("restart"), 0); }
}
export class Access extends RealAccess {
  #fails = false;
  /** Every question fails, as if the object could not be reached. */
  fail(fails: boolean) { this.#fails = fails; }
  protected override get machines() { if (this.#fails) throw new Error("access fails"); return super.machines; }
  age(name: string, ms: number) { this.ctx.storage.sql.exec("UPDATE machines SET expires_at = expires_at - ? WHERE name = ?", ms, name); }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), [root, target, name, method, act = "stored"] = url.pathname.split("/").slice(1);
    if (root !== "test") return worker.fetch(request, env);
    // As if the secret had been set.
    if (target === "enroll") return worker.fetch(new Request(new URL("/enroll", url), { method: "POST", headers: request.headers }), { ...env, ...await request.json() as object });
    const args = await request.json() as unknown[];
    if (target === "skill") { for (const [path, text] of Object.entries(args[0] as Record<string, string>)) await env.SKILLS.put(`releases/${env.RELEASE}/skills/${name}/${path}`, text); return Response.json(null); }
    if (target === "hostDirectory") return Response.json(await (env.DIRECTORY.getByName(`matrix~draven~${name}`) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method!]!(...args) ?? null);
    if (target === "hosted") return Response.json(await (env.SESSION.getByName(`matrix~draven~${name}/${method}`) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[act]!(...args) ?? null);
    if (target === "connection" && method === "name") return Response.json(connection);
    const stub = (target === "connection" ? env.CONNECTION.getByName(decodeURIComponent(name!)) : target === "access" ? env.ACCESS.getByName("access") : target === "treasury" ? env.TREASURY.getByName("treasury") : target === "directory" ? env.DIRECTORY.getByName(env.OWNER) : env.SESSION.getByName(`${env.OWNER}/${name}`)) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    try { return Response.json((await stub[method!]!(...args)) ?? null); } catch (error) { return Response.json({ crash: String(error) }); }
  },
} satisfies ExportedHandler<Env>;

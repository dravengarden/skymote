import { DurableObject } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, GenerationTask, Harness, hook, ToolTask, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { RemoteCodemodeSandbox } from "@earendil-works/pi-codemode/portable";
import { renderToolSample } from "@earendil-works/pi-codemode/declarations";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import { PiHarness, skills } from "agents/harness/pi";
import { manifest } from "agents/skills";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { seed, SPACES } from "./world";
import { Machine } from "./machine";
import { ROLE, SKILLS } from "./prompt";

interface Env { AI: any; SECRET: string; SESSION: DurableObjectNamespace<Session>; CODEMODE_SANDBOX: any;
  MACHINE?: { fetch: typeof fetch }; MACHINE_TOKEN?: { getToken(): Promise<any> } }
const MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";
const LIMIT = { calls: 100, parallel: 10, timeoutMs: 3_600_000, outputTokens: 10_000 };
const S = (properties: Record<string, any>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const str = (description?: string) => ({ type: "string", ...(description ? { description } : {}) });
const num = (description?: string) => ({ type: "number", ...(description ? { description } : {}) });

export class Session extends DurableObject<Env> {
  sql = this.ctx.storage.sql;
  boot = crypto.randomUUID().slice(0, 8);
  io = { read: 0, written: 0, statements: 0 };
  waiters: (() => void)[] = [];
  machine = new Machine(this.env as any);
  ai = createAI({ binding: this.env.AI });
  registry = createRegistry();
  harness = new PiHarness({
    harness: async ({ storage, context, instrument }) => {
      const models = createModels();
      models.setProvider(this.ai.provider);
      models.setProvider(this.faux());
      await this.install();
      return Harness.open(storage, instrument({ models, registry: this.registry, settings: { toolExecution: "sequential" } }), context);
    },
    defaults: { model: this.ai(MODEL as any), maxTurns: 50 },
  });
  lifecycle: any;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS script(id TEXT PRIMARY KEY, admitted INT, running INT, peak INT) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS call(script TEXT, id TEXT, state TEXT, runs INT, PRIMARY KEY(script,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS effect(id TEXT PRIMARY KEY, n INT, started INT, executes INT, ended INT) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS req(tools TEXT, bytes INT, boot TEXT); CREATE TABLE IF NOT EXISTS usage(json TEXT);
      CREATE TABLE IF NOT EXISTS world(ns TEXT, entity TEXT, id TEXT, json TEXT, PRIMARY KEY(ns,entity,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS boots(id TEXT, at INT);`);
    this.sql.exec("INSERT INTO boots VALUES(?,?)", this.boot, Date.now());
    this.lifecycle = Lifecycle.install(this).use(this.harness);
  }
  name() { return this.ctx.id.name ?? this.ctx.id.toString(); }

  // Stateless scripted model: "RUN\n<code>" calls codemode once, then answers with its result.
  faux() {
    const f = fauxProvider({ provider: "faux", models: [{ id: "scripted" }] });
    f.setResponses(Array.from({ length: 5000 }, () => (c: any) => {
      const m = [...c.messages].reverse().find((x: any) => x.role === "user" || x.role === "toolResult");
      const text = typeof m.content === "string" ? m.content : m.content.map((b: any) => b.text ?? "").join("");
      if (m.role === "user" && text.startsWith("RUN\n")) return fauxAssistantMessage([fauxToolCall("codemode", { code: text.slice(4) })], { stopReason: "toolUse" });
      return fauxAssistantMessage([fauxText(text)]);
    }));
    return f.provider;
  }

  // One slot row per call: survives restarts, so a replayed script cannot reset its counters.
  admit(script: string, id: string): string | undefined {
    return this.ctx.storage.transactionSync(() => {
      if (this.sql.exec("SELECT 1 FROM call WHERE script=? AND id=?", script, id).toArray().length) return;
      this.sql.exec("INSERT OR IGNORE INTO script VALUES(?,0,0,0)", script);
      const n = this.sql.exec("SELECT admitted FROM script WHERE id=?", script).one().admitted as number;
      if (n >= LIMIT.calls) return `This script used all ${LIMIT.calls} of its sandbox calls. Start another script, or combine commands.`;
      this.sql.exec("UPDATE script SET admitted=admitted+1 WHERE id=?", script);
      this.sql.exec("INSERT INTO call VALUES(?,?,'waiting',0)", script, id);
      return;
    });
  }
  async slot<T>(script: string, id: string, run: () => Promise<T>): Promise<T> {
    const take = () => this.ctx.storage.transactionSync(() => {
      const state = this.sql.exec("SELECT state FROM call WHERE script=? AND id=?", script, id).one().state;
      if (state === "waiting") {
        if ((this.sql.exec("SELECT running FROM script WHERE id=?", script).one().running as number) >= LIMIT.parallel) return false;
        this.sql.exec("UPDATE script SET running=running+1, peak=max(peak,running+1) WHERE id=?", script);
      }
      this.sql.exec("UPDATE call SET state='running', runs=runs+1 WHERE script=? AND id=?", script, id);
      return true;
    });
    while (!take()) await new Promise<void>((r) => this.waiters.push(r));
    try { return await run(); } finally {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE call SET state='done' WHERE script=? AND id=?", script, id);
        this.sql.exec("UPDATE script SET running=running-1 WHERE id=?", script);
      });
      const w = this.waiters; this.waiters = []; for (const r of w) r();
    }
  }

  async install() {
    if (this.registry.snapshot().extension("skymote")) return;
    const tool = (name: string, description: string, parameters: any, out: any, run: (a: any, key: string, signal: AbortSignal | undefined) => Promise<any>): ToolRegistration<any, any> => ({
      name, description, parameters, replay: "safe", callers: ["tools"], structuredOutputSchema: out,
      async execute(args: any, api: any, context: any) {
        const v = await run(args, api.callId, context.abortSignal);
        return { output: [{ type: "text", text: JSON.stringify(v) }], structuredOutput: v };
      },
    } as any);

    // Test tool: `n` marks the call; the effect finishes `ms` after its first start, like a command on the runner.
    const mark = tool("test_mark", "Test only.", S({ n: num(), ms: num() }), S({ n: num() }), async ({ n, ms }, key, signal) => {
      const now = Date.now();
      this.sql.exec("INSERT INTO effect VALUES(?,?,?,1,NULL) ON CONFLICT(id) DO UPDATE SET executes=executes+1", key, n, now);
      const started = this.sql.exec("SELECT started FROM effect WHERE id=?", key).one().started as number;
      const left = started + ms - now;
      if (left > 0) await new Promise<void>((r, j) => { setTimeout(r, left); signal?.addEventListener("abort", () => j(new Error("aborted"))); });
      this.sql.exec("UPDATE effect SET ended=? WHERE id=?", Date.now(), key);
      return { n };
    });
    const big = tool("test_big", "Test only.", S({ chars: num() }), S({ text: str() }), async ({ chars }) => ({ text: "x".repeat(chars) }));

    const m = this.machine, owner = this.name();
    const box = [
      tool("sandbox_create", "Create a Linux sandbox with Node 24, git and coreutils, or return it if it exists. It has no network. Files live in the working directory.", S({ id: str("your name for it: a-z, 0-9, -") }), S({ id: str() }), async ({ id }) => m.call("open", { box: `${owner}.${id}` }).then(() => ({ id }))),
      tool("sandbox_exec", "Run a shell command and wait for it. A command that fails resolves normally: check exitCode.", S({ id: str("sandbox id"), command: str(), timeout_ms: num("default 120000, at most 600000") }, ["id", "command"]), S({ exitCode: num(), stdout: str(), stderr: str() }), async ({ id, command, timeout_ms }, key, signal) => m.exec(`${owner}.${key}`, `${owner}.${id}`, command, timeout_ms ?? 120_000, signal)),
      tool("sandbox_write", "Write a text file; creates parent directories.", S({ id: str("sandbox id"), path: str("relative path"), text: str() }), S({ ok: { type: "boolean" } }), async ({ id, path, text }) => m.call("write", { box: `${owner}.${id}`, path, text })),
      tool("sandbox_read", "Read a text file.", S({ id: str("sandbox id"), path: str("relative path") }), S({ text: str() }), async ({ id, path }) => m.call("read", { box: `${owner}.${id}`, path })),
      tool("sandbox_list", "List this session's sandboxes.", S({}), { type: "array", items: S({ id: str() }) }, async () => (await m.call("list", { prefix: `${owner}.` })).map((x: string) => ({ id: x.slice(owner.length + 1) }))),
      tool("sandbox_destroy", "Delete a sandbox and its files.", S({ id: str("sandbox id") }), S({ ok: { type: "boolean" } }), async ({ id }) => m.call("destroy", { box: `${owner}.${id}` })),
    ];

    const world: Extension[] = Object.entries(SPACES).map(([ns, d]) => ({
      name: `world.${ns}`, namespace: { name: ns, description: d.about },
      tools: Object.entries(d.entities).flatMap(([entity, fields]) => {
        const props = Object.fromEntries(Object.entries(fields).map(([k, t]) => [k, { type: t }]));
        const row = S({ id: str(), ...props });
        const load = () => {
          const q = () => this.sql.exec("SELECT json FROM world WHERE ns=? AND entity=?", ns, entity).toArray().map((r) => JSON.parse(r.json as string));
          const rows = q(); if (rows.length) return rows;
          for (const r of seed(ns, entity)) this.sql.exec("INSERT INTO world VALUES(?,?,?,?)", ns, entity, r.id as string, JSON.stringify(r));
          return q();
        };
        const save = (r: any) => this.sql.exec("INSERT OR REPLACE INTO world VALUES(?,?,?,?)", ns, entity, r.id, JSON.stringify(r));
        const need = (id: string) => { const r = load().find((x) => x.id === id); if (!r) throw new Error(`no ${entity} ${id}`); return r; };
        return [
          tool(`${ns}__list_${entity}s`, `List ${entity}s, 10 per page.`, S({ page: num("starts at 1") }, []), S({ items: { type: "array", items: row }, pages: num() }), async ({ page = 1 }) => { const a = load(); return { items: a.slice(page * 10 - 10, page * 10), pages: Math.ceil(a.length / 10) }; }),
          tool(`${ns}__get_${entity}`, `Get one ${entity}.`, S({ id: str() }), row, async ({ id }) => need(id)),
          tool(`${ns}__create_${entity}`, `Create a ${entity}.`, S(props), row, async (a, key) => { load(); const r = { id: `new_${key}`, ...a }; save(r); return r; }),
          tool(`${ns}__update_${entity}`, `Change fields of a ${entity}.`, S({ id: str(), set: S(props, []) }), row, async ({ id, set }) => { const r = { ...need(id), ...set }; save(r); return r; }),
        ];
      }),
    }));

    const guarded = new Set([...box.map((t) => t.name), "test_mark"]);
    const wrapped = [...box, mark].map((t: any) => ({ ...t, execute: (a: any, api: any, c: any) => {
      const id = api.callId, script = id.slice(0, id.lastIndexOf("/"));
      return this.slot(script, id, () => t.execute(a, api, c));
    } }));
    this.registry.install({
      name: "skymote",
      namespace: { name: "sandbox", description: "Linux sandboxes: files and commands. Types are above." },
      sections: [
        { key: "role", tag: false, render: () => ROLE },
        { key: "sandbox_api", render: () => box.map((t: any) => renderToolSample({ name: t.name, description: t.description, inputSchema: t.parameters, outputSchema: t.structuredOutputSchema })).join("\n") },
      ],
      tools: wrapped as any,
      hooks: [
        hook(ToolTask, { beforeTool: (call: any) => {
          if (call.name === "codemode" && !call.parent) {
            let p; try { p = parseCodemodeSource(call.arguments.code); } catch { return; } // Pi reports the error
            const o = { max_output_tokens: Math.min(p.options.maxOutputTokens ?? LIMIT.outputTokens, LIMIT.outputTokens), timeout_ms: Math.min(p.options.timeoutMs ?? LIMIT.timeoutMs, LIMIT.timeoutMs) };
            const body = p.options.maxOutputTokens === undefined && p.options.timeoutMs === undefined && !/^\s*\/\/ @options:/.test(call.arguments.code) ? "\n" + p.code : p.code;
            return { arguments: { code: `// @options: ${JSON.stringify(o)}${body}` } };
          }
          if (call.parent && guarded.has(call.name)) {
            const block = this.admit(call.id.slice(0, call.id.lastIndexOf("/")), call.id);
            if (block) return { block };
          }
          return;
        } } as any),
        hook(GenerationTask, { beforeProviderRequest: ({ payload }: any) => {
          this.sql.exec("INSERT INTO req VALUES(?,?,?)", JSON.stringify((payload.tools ?? []).map((t: any) => t.function?.name ?? t.name)), JSON.stringify(payload).length, this.boot);
          return undefined;
        }, afterResponse: (m: any) => { this.sql.exec("INSERT INTO usage VALUES(?)", JSON.stringify({ ...m.usage, stop: m.stopReason, err: m.errorMessage })); } } as any),
      ],
    });
    this.registry.install({ name: "test", namespace: { name: "test", description: "Test helpers; do not use." }, tools: [big] });
    for (const e of world) this.registry.install(e);
    const code = createCodemodeExtension({ models: false, maxOutputTokens: LIMIT.outputTokens,
      sandbox: new RemoteCodemodeSandbox({ remote: () => this.env.CODEMODE_SANDBOX.getByName(this.name()) }) });
    this.registry.install(code);
    const sk: any = await skills([manifest(SKILLS)]);
    this.registry.install({ ...sk, namespace: undefined, tools: sk.tools.map((t: any) => ({ ...t, callers: ["tools"] })),
      sections: [{ key: "skills", render: () => "A skill is a guide for one kind of task. If one matches, first run `return await tools.activate_skill({ name })` and follow it.\n" + SKILLS.skills.map((s) => `- ${s.name}: ${s.description}`).join("\n") }] });
    this.codemode = code.tools![0];
  }
  codemode: any;

  async op(path: string, b: any): Promise<unknown> {
    const h = this.harness;
    if (path === "submit") {
      await h.pi();
      await h.root({ agent: { modelTools: [this.codemode] } } as any);
      if (b.faux) await h.session().setModel({ provider: "faux", id: "scripted" });
      return h.submit(b.prompt, { operationId: b.op });
    }
    if (path === "wait") { let t: any; try { return await Promise.race([h.wait(b.op), new Promise((r) => { t = setTimeout(() => r({ status: "running" }), b.ms ?? 20_000); })]); } finally { clearTimeout(t); } }
    if (path === "messages") return h.messages();
    if (path === "abort") return h.abort();
    if (path === "restart") { setTimeout(() => this.ctx.abort("spike restart"), 0); return { ok: true }; }
    if (path === "crash-script") { await this.env.CODEMODE_SANDBOX.getByName(this.name()).crash().catch(() => {}); return { ok: true }; }
    if (path === "bare") return { tables: this.sql.exec("SELECT name FROM sqlite_master WHERE type='table'").toArray().map((r) => r.name), bytes: this.sql.databaseSize, alarm: await this.ctx.storage.getAlarm(), world: this.sql.exec("SELECT count(*) c FROM world").one().c, calls: this.sql.exec("SELECT count(*) c FROM usage").one().c };
    if (path === "ping") return { boot: this.boot, at: Date.now() };
    if (path === "stats") return { boot: this.boot, retries: this.machine.retries, bytes: this.sql.databaseSize, boots: this.sql.exec("SELECT * FROM boots").toArray(), scripts: this.sql.exec("SELECT * FROM script").toArray(),
      effects: this.sql.exec("SELECT count(*) c, count(DISTINCT n) d, sum(executes>1) re, max(executes) mx, min(started) first, max(ended) last FROM effect").one(),
      reqs: this.sql.exec("SELECT tools, count(*) c, max(bytes) mx FROM req GROUP BY tools").toArray(), usage: this.sql.exec("SELECT json FROM usage").toArray().map((r) => JSON.parse(r.json as string)) };
    if (path === "world") return this.sql.exec("SELECT json FROM world WHERE ns=? AND entity=?", b.ns, b.entity).toArray().map((r) => JSON.parse(r.json as string));
    if (path === "machine") return this.machine.raw(b.path, b.body);
    if (path === "timed") { const out = []; const one = async () => { const t = Date.now(); try { const r = await this.machine.once(b.path, b.body); return [Date.now() - t, JSON.stringify(r).length]; } catch (e: any) { return [Date.now() - t, String(e.message).slice(0, 80)]; } };
      for (let i = 0; i < (b.n ?? 1); i++) out.push(b.parallel ? await Promise.all(Array.from({ length: b.parallel }, one)) : await one()); return out; }
    if (path === "where") return { colo: (await (await fetch("https://speed.cloudflare.com/cdn-cgi/trace")).text()).match(/colo=(\w+)/)?.[1] };
    if (path === "delete") { await this.lifecycle.disableAlarms?.(); await this.lifecycle.dispose?.(); await this.ctx.storage.deleteAll(); setTimeout(() => this.ctx.abort("deleted"), 0); return { ok: true }; }
    throw new Error("unknown op");
  }
  async fetch(req: Request) { // idle clients: hibernating WebSocket
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage(ws: WebSocket) { ws.send(JSON.stringify({ boot: this.boot })); }
}

export default {
  async fetch(req: Request, env: Env) {
    const u = new URL(req.url), given = new TextEncoder().encode(req.headers.get("authorization") ?? ""), want = new TextEncoder().encode(`Bearer ${env.SECRET}`);
    if (!env.SECRET || given.length !== want.length || !crypto.subtle.timingSafeEqual(given, want)) return new Response("no", { status: 401 });
    const [, session, path] = u.pathname.split("/");
    const s = env.SESSION.getByName(session!);
    if (path === "ws") return s.fetch(req);
    try { return Response.json(await (s as any).op(path!, req.method === "POST" ? await req.json() : {}) ?? null); }
    catch (e: any) { return Response.json({ error: String(e?.message ?? e) }, { status: 500 }); }
  },
};

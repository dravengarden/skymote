import { check, type HostTools, type Server } from "../connections/definitions.ts";
import { answer, declarations, request, type Reply } from "../connections/host.ts";
import { DurableObject } from "cloudflare:workers";
import type { ContentBlock, InitializeResponse, ListSessionsResponse, SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { withDeadline } from "@skymote/sandbox";
import { still, type Holder } from "../access.ts";
import { budgetMeta } from "../budget.ts";
import type { Env } from "../env.ts";
import { scopeOf, stillGranted, verify } from "../host.ts";
import type { SessionInfo } from "../sessions.ts";
import { treasuryOf } from "../treasury.ts";

/** Sandboxes have directories of their own, so a session has only this one. */
const CWD = "/";
/** So many sessions can be open on one connection. Their IDs have to fit into what a sleeping socket keeps. */
const MAX_OPEN = 32;
const MAX_MESSAGE = 4_000_000;
/** What the blocks of a prompt may take in total, as JSON. */
const MAX_BLOCKS = 500_000;
/** After so many characters the client has to show that it has received them, and how long that may take. */
const WINDOW = 500_000, WINDOW_MS = 25_000;
const VERSION = 2;
/** Closed because the token has ended or was revoked. The next attempt gets a 401. */
const NO_ACCESS = 4401;

type Params = Record<string, unknown>;
/** What is remembered while the object sleeps. It is gone with the socket, so nothing has to be cleaned up. */
type Memory = { holder?: Holder; ready: boolean; open: string[] };

class Refusal extends Error {
  readonly code: number; readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) { super(message); this.code = code; this.data = data; }
}
const invalid = (message: string) => new Refusal(-32602, message);
const unknownSession = (sessionId: string) => new Refusal(-32002, "There is no such session", { sessionId });

const PIN = "_skymote/pin";
/** A host's client gives a newer token before the old one ends. */
const AUTHORIZE = "_skymote/authorize";
/** In `replayFrom`: everything after an entry, whose number was in `_meta["skymote/entry"]` of an update. Some of what came before is repeated. */
const AFTER = "_skymote/after";
const greeting: InitializeResponse = {
  protocolVersion: VERSION, info: { name: "skymote", title: "Skymote", version: "0.1.0" },
  capabilities: {
    auth: { status: {} },
    // `keepsPrompts`: an `idempotencyKey` is known as long as the session exists, also for a prompt that still waits.
    session: { prompt: {}, delete: {}, title: {}, _meta: { "skymote/keepsPrompts": true, [PIN]: true, [AFTER]: true } },
  },
};

/**
 * One ACP connection. It speaks the protocol and holds the socket; everything else is in the directory and the sessions. It
 * has no storage of its own, and it sleeps whenever nothing is said, also while its sessions are open.
 */
export class Connection extends DurableObject<Env> {
  /** Sent since the client last showed that it reads. */
  #unread = 0;
  #reading?: Promise<void>;
  #answers = new Map<string, (message: Params) => void>();
  /** Sessions that are being opened, so that many requests at once cannot pass the limit. */
  #opening = 0;
  /** Opening and closing of one session, one after the other. */
  #turns = new Map<string, { end: Promise<void>; close: AbortController }>();
  /** How often the client has stopped a session. */
  #stops = new Map<string, number>();

  /** For so long an answer about access is good for what is sent to the client. */
  protected recheckMs = 60_000;
  /** When the client was last known to have access, and the check that runs now. Checks run one after the other, so messages keep their order. */
  #trusted = -Infinity;
  #checks: Promise<unknown> = Promise.resolve();

  /** Only the Worker calls this, after it checked who it is. The name of the object says whose objects it may use, the header by what right. */
  override async fetch(request: Request): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ holder: JSON.parse(request.headers.get("skymote-holder")!) as Holder, ready: false, open: [] } satisfies Memory);
    this.#trusted = Date.now();
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string") return this.#disconnect(socket, 1003, "Only text");
    if (data.length > MAX_MESSAGE) return this.#disconnect(socket, 1009, "Too long");
    let message: unknown;
    try { message = JSON.parse(data); } catch { this.#endTools(); if (await this.#allowed(socket)) this.#send(socket, { id: null, error: { code: -32700, message: "This is not JSON" } }); return; }
    const { id, method, params } = (message !== null && typeof message === "object" ? message : {}) as Params;
    const known = typeof id === "string" || typeof id === "number" || id === null;
    if (known && method === undefined) {
      const key = String(id);
      if (this.#pending.has(key) && !await this.#allowed(socket)) return;
      return this.#answers.get(key)?.(message as Params);
    }
    if (!(await this.#allowed(socket))) return;
    if (typeof method !== "string" || (id !== undefined && !known)) {
      this.#endTools();
      this.#send(socket, { id: null, error: { code: -32600, message: "This is not a request" } }); return;
    }
    const given = params !== null && typeof params === "object" ? params as Params : {};
    try {
      if (id === undefined) return await this.#notified(socket, method, given);
      await this.#reply(socket, { id, result: await this.#answer(socket, method, given) });
    } catch (error) {
      if (error instanceof Lost) return this.#disconnect(socket, 1011, "The outcome of a prompt is not known");
      if (!(error instanceof Refusal)) console.error(method, error);
      if (id === undefined) return;
      const { code, message, data } = error instanceof Refusal ? error : new Refusal(-32603, "Skymote failed");
      await this.#reply(socket, { id, error: { code, message, ...(data === undefined ? {} : { data }) } });
    }
  }
  #disconnect(socket: WebSocket, code: number, reason: string) {
    this.#endTools();
    socket.close(code, reason);
  }
  override async webSocketClose(socket: WebSocket) { await this.#left(socket); }
  override async webSocketError(socket: WebSocket) { await this.#left(socket); }
  /** The work goes on. If this does not get through, the next delivery finds nobody. */
  async #left(socket: WebSocket) {
    this.#endTools();
    try { socket.close(); } catch { /* it is closed already */ }
    const { open } = this.#memory(socket);
    this.#remember(socket, { ready: false, open: [] });
    await Promise.all(open.map((id) => this.#session(id).unsubscribe(this.ctx.id.name!)));
  }

  /** Whether the client still has access. If not, or if that cannot be found out, the socket is closed. */
  #allowed(socket: WebSocket): Promise<boolean> {
    const result = this.#checks.then(async () => {
      if (socket.readyState !== WebSocket.OPEN) { this.#endTools(); return false; }
      const { holder } = this.#memory(socket);
      if (!holder) { this.#disconnect(socket, 1012, "Skymote was updated"); return false; } // the socket is from before this was kept
      try {
        if (await still(this.env, this.#user, holder)) {
          this.#trusted = Date.now();
          if (this.#pending.size) {
            const allowed = this.#allowedTools(socket);
            for (const p of this.#pending.values()) if (!Object.hasOwn(allowed, p.name)) p.end(false);
          }
          return true;
        }
        this.#disconnect(socket, NO_ACCESS, "The access has ended");
      } catch (error) { console.error("access", error); this.#disconnect(socket, 1013, "It is not known who has access"); }
      return false;
    });
    this.#checks = result;
    return result;
  }

  /** Whether something may be sent to it now. */
  /** The end of a host's token is known here, so it counts at once. */
  async #trusts(socket: WebSocket) { const { holder } = this.#memory(socket); return holder && "machine" in holder && Date.now() - this.#trusted < this.recheckMs || await this.#allowed(socket); }

  /** The work before it can have taken long, so access may have ended meanwhile. */
  async #reply(socket: WebSocket, message: object) { if (await this.#trusts(socket)) this.#send(socket, message); }

  // Calls from a session.

  /** `false` if nobody listens. */
  async deliver(sessionId: string, updates: SessionUpdate[]): Promise<boolean> {
    const socket = this.ctx.getWebSockets()[0];
    if (!socket || !(await this.#trusts(socket)) || socket.readyState !== WebSocket.OPEN || !this.#memory(socket).open.includes(sessionId)) { this.#endTools(sessionId); return false; }
    for (const update of updates) if (!this.#send(socket, { method: "session/update", params: { sessionId, update } })) return false;
    try { await this.#read(socket); return true; } catch { this.drop(); return false; }
  }
  /** It has missed something. After it has connected again it can ask for everything. */
  drop() { this.#endTools(); for (const socket of this.ctx.getWebSockets()) socket.close(1011, "This client did not keep up"); }
  /**
   * A socket takes everything and keeps in memory what the client does not read. So from time to time the client is asked
   * something. Any client answers, if only that it does not know the method.
   */
  async #read(socket: WebSocket) {
    if (this.#unread < WINDOW) return this.#reading;
    this.#unread = 0;
    const id = `read-${crypto.randomUUID()}`;
    return (this.#reading = withDeadline(WINDOW_MS, undefined, "the client", () => new Promise<void>((done) => {
      this.#answers.set(id, () => done());
      this.#send(socket, { id, method: "_skymote/read", params: {} });
    })).finally(() => { this.#answers.delete(id); this.#reading = undefined; }));
  }
  /** The session was deleted. */
  ended(sessionId: string) { const socket = this.ctx.getWebSockets()[0]; if (socket) this.#forget(socket, sessionId); else this.#endTools(sessionId); }

  protected hostTools() { return this.env.HOST_TOOLS; }
  #allowedTools(socket: WebSocket): HostTools {
    const holder = this.#memory(socket).holder;
    if (!holder || !("grant" in holder) || !stillGranted(holder.grant, this.env.HOSTS)) return {};
    return Object.fromEntries(Object.entries(this.hostTools() ?? {}).filter(([, s]) => s.from.includes(holder.grant.host)));
  }

  async #servers(socket: WebSocket, params: Params, close?: AbortSignal): Promise<Server[]> {
    if (!Array.isArray(params.mcpServers) || !params.mcpServers.length) return [];
    const allowed = this.#allowedTools(socket);
    const ids: string[] = [];
    const stop = () => { for (const id of ids) this.stopTool(id); };
    close?.addEventListener("abort", stop, { once: true });
    try {
      close?.throwIfAborted();
      const list = declarations(params.mcpServers, allowed);
      const servers = await Promise.all(list.map(async ({ name, serverId }) => {
        const id = crypto.randomUUID();
        ids.push(id);
        const reply = await this.#request(socket, id, name, serverId, 10_000);
        if ("code" in reply || reply.value.nextCursor != null) throw invalid("No complete tool list");
        return { name, serverId, about: allowed[name]!.about, tools: reply.value.tools };
      }));
      check(servers);
      return servers;
    } catch {
      if (close) checkOpen(close);
      throw invalid("Expected a complete list of allowed read-only tools");
    } finally { close?.removeEventListener("abort", stop); stop(); }
  }

  /** Keep subscriptions alive for final updates while close or delete is in flight. */
  #closing = new Map<string, number>();
  #pending = new Map<string, { name: string; session?: string; end: (cancel: boolean) => void }>();
  stopTool(id: string) { this.#pending.get(id)?.end(true); }
  #endTools(session?: string, cancel = false) {
    for (const p of this.#pending.values()) if (session === undefined || p.session === session) p.end(cancel);
  }
  async hostCall(id: string, sessionId: string, name: string, serverId: string, tool: string, args: unknown): Promise<Reply> {
    const socket = this.ctx.getWebSockets()[0];
    if (!socket || this.#closing.has(sessionId) || !this.#memory(socket).open.includes(sessionId)) return { code: "unreachable" };
    return this.#request(socket, id, name, serverId, 30_000, { sessionId, name: tool, args });
  }

  async #request(socket: WebSocket, id: string, name: string, serverId: string, ms: number, call?: Parameters<typeof request>[2]): Promise<Reply> {
    const allowed = () => Object.hasOwn(this.#allowedTools(socket), name);
    const done = Promise.withResolvers<Reply>();
    let sent = false;
    const end = (cancel: boolean) => {
      if (!this.#pending.delete(id)) return;
      this.#answers.delete(id);
      if (cancel && sent && socket.readyState === WebSocket.OPEN && allowed()) this.#send(socket, { method: "$/cancel_request", params: { requestId: id } });
      done.resolve({ code: "unreachable" });
    };
    // Register before the first await so a stop during the access check prevents sending.
    this.#pending.set(id, { name, session: call?.sessionId, end });
    try {
      if (!await this.#allowed(socket) || !allowed() || !this.#pending.has(id)) return { code: "unreachable" };
      this.#answers.set(id, (message) => {
        if (!this.#pending.has(id)) return;
        done.resolve(allowed() ? answer(message) : { code: "unreachable" });
        end(false);
      });
      if (!this.#send(socket, request(id, serverId, call))) return { code: "unreachable" };
      sent = true;
      const until = Date.now() + ms;
      // A renewal can move the token's end while we wait.
      for (;;) {
        const holder = this.#memory(socket).holder;
        if (!holder || !("grant" in holder) || holder.grant.until <= Date.now()) return { code: "unreachable" };
        const left = Math.min(until, holder.grant.until) - Date.now();
        try { return await withDeadline(left, undefined, "host", () => done.promise); }
        catch { if (Date.now() >= until) { end(true); return { code: "timeout" }; } }
      }
    } catch { return { code: "unreachable" }; }
    finally { end(false); }
  }

  // Calls from the client.

  async #notified(socket: WebSocket, method: string, params: Params) {
    if (method !== "session/cancel" || !this.#memory(socket).ready) return;
    const id = params["sessionId"];
    if (typeof id !== "string" || !this.#memory(socket).open.includes(id)) return;
    this.#stopped(id);
    await this.#session(id).cancel().catch(() => this.#session(id).cancel()); // it may have restarted
  }

  async #answer(socket: WebSocket, method: string, params: Params): Promise<unknown> {
    if (method === "initialize") {
      const version = params["protocolVersion"];
      if (typeof version !== "number") throw invalid("`protocolVersion` is missing");
      if (version < VERSION) throw new Refusal(-32022, "Skymote speaks only version 2", { requested: version, supported: [VERSION] });
      this.#remember(socket, { ready: true });
      if (!Object.keys(this.#allowedTools(socket)).length) return greeting;
      return { ...greeting, capabilities: { ...greeting.capabilities, session: { ...greeting.capabilities!.session, mcp: { acp: {} } } } };
    }
    if (!this.#memory(socket).ready) throw new Refusal(-32600, "The first request is `initialize`");
    const sessionId = () => { const id = params["sessionId"]; if (typeof id !== "string") throw invalid("`sessionId` is missing"); return id; };
    switch (method) {
      case "auth/status": { const { holder } = this.#memory(socket); return { state: "authenticated", accounts: [{ label: holder && "grant" in holder ? holder.grant.user : this.#user, active: true }] }; }
      case AUTHORIZE: return this.#authorize(socket, params["token"]);
      case "session/list": return this.#list(params);
      case "session/new": return this.#new(socket, params);
      case "session/resume": return this.#resume(socket, sessionId(), params);
      case "session/prompt": return this.#prompt(socket, sessionId(), params);
      case "session/close": return this.#close(socket, sessionId());
      case "session/delete": return this.#close(socket, sessionId(), true);
      case "session/set_title": return this.#title(sessionId(), params["title"]);
      case PIN: {
        if (typeof params["pinned"] !== "boolean") throw invalid("`pinned` is missing");
        await this.#existing(sessionId()); await this.#directory.pin(sessionId(), params["pinned"]);
        return {};
      }
      default: throw new Refusal(-32601, `Skymote does not know \`${method.slice(0, 100)}\``);
    }
  }

  /** Only for the same session of the same host and user. The allowance in it counts, too. */
  async #authorize(socket: WebSocket, token: unknown) {
    const { holder } = this.#memory(socket);
    if (!holder || !("grant" in holder)) throw new Refusal(-32601, "Only the client of a host can do this");
    const next = typeof token === "string" ? await verify(token, this.env.HOSTS, holder.grant.audience) : undefined;
    if (!next || scopeOf(next.grant) !== this.#user) throw invalid("This token is not valid for this session");
    const spending = await treasuryOf(this.env).allow(this.#user, next.allowance.rev, next.allowance.spend);
    const now = this.#memory(socket).holder; // another one may have come in between
    if (now && "grant" in now && next.grant.until > now.grant.until) this.#remember(socket, { holder: { grant: next.grant } });
    return { _meta: { "skymote/spending": spending } };
  }

  async #list(params: Params): Promise<ListSessionsResponse> {
    const { cwd, cursor } = params;
    if (cwd != null && !isAbsolute(cwd)) throw invalid("`cwd` is not an absolute path");
    if (cursor != null && (typeof cursor !== "string" || !/^\d{1,16}_[0-9a-f-]{36}$/.test(cursor))) throw invalid("This is not a cursor of Skymote");
    if (cwd != null && !isRoot(cwd)) return { sessions: [] };
    const { sessions, next } = await this.#directory.page(cursor as string | undefined ?? undefined);
    return { sessions: sessions.map((s) => ({ sessionId: s.id, cwd: CWD, title: s.title, updatedAt: time(s), _meta: { "skymote/pinned": s.pinned } })), ...(next ? { nextCursor: next } : {}) };
  }

  async #new(socket: WebSocket, params: Params) {
    place(params, this.#allowedTools(socket));
    return this.#room(socket, async (taken) => {
      const servers = await this.#servers(socket, params);
      const { id } = await this.#directory.create();
      try { await this.#inTurn(id, () => this.#watch(socket, id, servers, undefined, taken)); } catch (error) { await this.#directory.delete(id); throw error; }
      return { sessionId: id };
    });
  }

  async #resume(socket: WebSocket, id: string, params: Params) {
    place(params, this.#allowedTools(socket));
    const from = params["replayFrom"] as Params | null | undefined;
    const entry = from?.["type"] === AFTER ? from["entry"] : 0;
    if (from != null && from["type"] !== "start" && from["type"] !== AFTER) throw invalid(`Skymote can replay from \`start\` or \`${AFTER}\``);
    if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < 0) throw invalid("`entry` is not the number of an entry");
    const info = await this.#inTurn(id, async (close) => {
      checkOpen(close);
      const info = await this.#existing(id);
      checkOpen(close);
      const watch = async (taken?: () => void) => {
        const servers = await this.#servers(socket, params, close);
        checkOpen(close);
        await this.#watch(socket, id, servers, from == null ? undefined : entry, taken);
      };
      await (this.#memory(socket).open.includes(id) ? watch() : this.#room(socket, watch));
      return info;
    });
    await this.deliver(id, [{ sessionUpdate: "session_info_update", title: info.title || null, updatedAt: time(info) }]);
    return {};
  }

  /** From now on the session's updates go to this connection. Called inside the session's turn. */
  async #watch(socket: WebSocket, id: string, servers: Server[], after: number | undefined, taken = () => {}) {
    const { open } = this.#memory(socket);
    if (!open.includes(id)) this.#remember(socket, { open: [...open, id] });
    taken();
    try { if (!(await this.#session(id).subscribe(this.ctx.id.name!, after, servers))) throw unknownSession(id); } catch (error) { this.#forget(socket, id); throw error; }
  }

  async #prompt(socket: WebSocket, id: string, params: Params) {
    if (!this.#memory(socket).open.includes(id)) throw unknownSession(id);
    const given = params["idempotencyKey"];
    if (given != null && (typeof given !== "string" || given === "" || given.length > 255 || given.includes("\0") || !given.isWellFormed())) throw invalid("`idempotencyKey` has 1 to 255 characters");
    const { text, blocks } = read(params["prompt"]), key = given as string | null | undefined ?? crypto.randomUUID();
    const stops = this.#stops.get(id);
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.#session(id).insert(text, { key, client: this.ctx.id.name!, stopped: this.#stops.get(id) !== stops, ...(blocks ? { blocks } : {}) });
        if ("unwatched" in result) throw new Lost(); // it would not see the answer
        if ("messageId" in result) return result;
        throw "refused" in result ? new Refusal(-32603, result.refused, result.budget && { _meta: budgetMeta(result.budget) }) : new Refusal(-32800, "The prompt was cancelled");
      } catch (error) {
        // The session may have restarted. The key makes it safe to ask again.
        if (error instanceof Refusal || error instanceof Lost) throw error;
        console.error("prompt", error);
        // An error would say that the prompt is not in the conversation, and nobody knows that now.
        if (attempt === 2) throw new Lost();
        await new Promise((r) => setTimeout(r, 300 * 4 ** attempt));
      }
    }
  }

  async #close(socket: WebSocket, id: string, remove = false) {
    this.#closing.set(id, (this.#closing.get(id) ?? 0) + 1);
    try {
      if (!remove) this.#stopped(id);
      this.#turns.get(id)?.close.abort();
      this.#endTools(id, true);
      if (remove) {
        // The offer may predate the current settings. The directory owns deletion and its retries.
        try { await this.#session(id).withdrawTools(); } catch { /* erase also withdraws the offer */ }
        await this.#directory.delete(id);
        this.#forget(socket, id);
      } else {
        await this.#inTurn(id, async () => {
          if (this.#memory(socket).open.includes(id)) { await this.#session(id).close(this.ctx.id.name!); this.#forget(socket, id); }
        });
      }
      return {};
    } finally {
      const left = this.#closing.get(id)! - 1;
      if (left) this.#closing.set(id, left); else this.#closing.delete(id);
    }
  }

  async #title(id: string, given: unknown) {
    const title = typeof given === "string" ? given.trim().slice(0, 200) : "";
    if (title === "") throw invalid("A title is not empty");
    await this.#existing(id);
    await this.#directory.rename(id, title);
    await this.#session(id).tell([{ sessionUpdate: "session_info_update", title }]);
    return { title };
  }

  // Help.

  async #existing(id: string): Promise<SessionInfo> { const info = await this.#directory.get(id); if (!info) throw unknownSession(id); return info; }
  /** Keep a place for a session, until it is `taken` or the work ends. */
  async #room<T>(socket: WebSocket, open: (taken: () => void) => Promise<T>): Promise<T> {
    if (this.#memory(socket).open.length + this.#opening >= MAX_OPEN) throw new Refusal(-32603, `At most ${MAX_OPEN} sessions can be open. Close one first`);
    let kept = 1;
    const taken = () => { this.#opening -= kept; kept = 0; };
    this.#opening++;
    try { return await open(taken); } finally { taken(); }
  }
  /** A close interrupts discovery in all earlier turns, including those still waiting to start. */
  #inTurn<T>(id: string, work: (close: AbortSignal) => Promise<T>): Promise<T> {
    const before = this.#turns.get(id);
    const close = before && !before.close.signal.aborted ? before.close : new AbortController();
    const result = (before?.end ?? Promise.resolve()).then(() => work(close.signal));
    const end = result.then(() => {}, () => {}).then(() => { if (this.#turns.get(id)?.end === end) this.#turns.delete(id); });
    this.#turns.set(id, { end, close });
    return result;
  }
  #stopped(id: string) { this.#stops.set(id, (this.#stops.get(id) ?? 0) + 1); }
  #memory(socket: WebSocket): Memory { return socket.deserializeAttachment() as Memory; }
  #remember(socket: WebSocket, change: Partial<Memory>) { socket.serializeAttachment({ ...this.#memory(socket), ...change }); }
  #forget(socket: WebSocket, id: string) { this.#endTools(id); this.#remember(socket, { open: this.#memory(socket).open.filter((o) => o !== id) }); }
  #send(socket: WebSocket, message: object) { const text = JSON.stringify({ jsonrpc: "2.0", ...message }); this.#unread += text.length; try { socket.send(text); return true; } catch { this.#endTools(); return false; } }
  get #user() { return this.ctx.id.name!.slice(0, this.ctx.id.name!.lastIndexOf("/")); }
  get #directory() { return this.env.DIRECTORY.getByName(this.#user); }
  #session(id: string) { return this.env.SESSION.getByName(`${this.#user}/${id}`); }
}

/** It is not known whether a prompt arrived. */
class Lost extends Error {}

const time = (s: SessionInfo) => new Date(s.updatedAt).toISOString();
const isAbsolute = (path: unknown): path is string => typeof path === "string" && path.startsWith("/");
const isRoot = (path: string) => /^\/+$/.test(path);

function checkOpen(close: AbortSignal) {
  if (close.aborted) throw new Refusal(-32800, "The session was closed");
}

function place(params: Params, allowed: HostTools) {
  const { cwd, additionalDirectories, mcpServers } = params;
  if (!isAbsolute(cwd)) throw invalid("`cwd` is not an absolute path");
  if (!isRoot(cwd)) throw invalid("A session of Skymote has only the directory `/`");
  if (Array.isArray(additionalDirectories) && additionalDirectories.length) throw invalid("Skymote has no other directories");
  if (Array.isArray(mcpServers) && mcpServers.length && !Object.keys(allowed).length) throw invalid("Skymote does not connect to MCP servers");
}

/** What the model gets. Links are never opened. The blocks are kept if they say more than the text, so that a replay shows them. */
function read(given: unknown): { text: string; blocks?: ContentBlock[] } {
  if (!Array.isArray(given) || given.length === 0) throw invalid("`prompt` is empty");
  let links = false;
  const parts: string[] = [], blocks = given.map((b: Params): ContentBlock => {
    if (b?.["type"] === "text" && typeof b["text"] === "string") { parts.push(b["text"]); return { type: "text", text: b["text"] }; }
    if (b?.["type"] === "resource_link" && typeof b["uri"] === "string" && typeof b["name"] === "string") {
      links = true;
      parts.push(`[${b["name"].replace(/[[\]]/g, "")}](${b["uri"]})`);
      const more = Object.fromEntries(["title", "description", "mimeType"].flatMap((k) => typeof b[k] === "string" ? [[k, b[k]]] : []));
      return { type: "resource_link", name: b["name"], uri: b["uri"], ...more };
    }
    throw invalid("Skymote takes only text and links");
  });
  if (JSON.stringify(blocks).length > MAX_BLOCKS) throw invalid("This prompt is too long");
  return { text: parts.join(links ? "\n" : ""), ...(links || blocks.length > 1 ? { blocks } : {}) };
}

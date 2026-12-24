import { DurableObject } from "cloudflare:workers";
import type { ContentBlock, InitializeResponse, ListSessionsResponse, SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { Env } from "../env.ts";
import type { SessionInfo } from "../sessions.ts";

/** Sandboxes have directories of their own, so a session has only this one. */
const CWD = "/";
/** So many sessions can be open on one connection. Their IDs have to fit into what a sleeping socket keeps. */
const MAX_OPEN = 32;
const MAX_MESSAGE = 4_000_000;
const VERSION = 2;

type Params = Record<string, unknown>;
/** What is remembered while the object sleeps. It is gone with the socket, so nothing has to be cleaned up. */
type Memory = { ready: boolean; open: string[] };

class Refusal extends Error {
  readonly code: number; readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) { super(message); this.code = code; this.data = data; }
}
const invalid = (message: string) => new Refusal(-32602, message);
const unknownSession = (sessionId: string) => new Refusal(-32002, "There is no such session", { sessionId });

const PIN = "_skymote/pin";
const greeting: InitializeResponse = {
  protocolVersion: VERSION, info: { name: "skymote", title: "Skymote", version: "0.1.0" },
  capabilities: {
    auth: { status: {} },
    // `keepsPrompts`: an `idempotencyKey` is known as long as the session exists, also for a prompt that still waits.
    session: { prompt: {}, delete: {}, title: {}, _meta: { "skymote/keepsPrompts": true, [PIN]: true } },
  },
};

/**
 * One ACP connection. It speaks the protocol and holds the socket; everything else is in the directory and the sessions. It
 * has no storage of its own, and it sleeps whenever nothing is said, also while its sessions are open.
 */
export class Connection extends DurableObject<Env> {
  /** Only the Worker calls this, after it checked who it is. The name of the object says who. */
  override async fetch(): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ ready: false, open: [] } satisfies Memory);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string") return socket.close(1003, "Only text");
    if (data.length > MAX_MESSAGE) return socket.close(1009, "Too long");
    let message: unknown;
    try { message = JSON.parse(data); } catch { return this.#send(socket, { id: null, error: { code: -32700, message: "This is not JSON" } }); }
    const { id, method, params } = (message !== null && typeof message === "object" ? message : {}) as Params;
    const known = typeof id === "string" || typeof id === "number" || id === null;
    if (typeof method !== "string" || (id !== undefined && !known)) {
      // A response: this side never asks anything.
      if (known && method === undefined) return;
      return this.#send(socket, { id: null, error: { code: -32600, message: "This is not a request" } });
    }
    const given = params !== null && typeof params === "object" ? params as Params : {};
    try {
      if (id === undefined) return await this.#notified(socket, method, given);
      this.#send(socket, { id, result: await this.#answer(socket, method, given) });
    } catch (error) {
      if (error instanceof Lost) return socket.close(1011, "The outcome of a prompt is not known");
      if (!(error instanceof Refusal)) console.error(method, error);
      if (id === undefined) return;
      const { code, message, data } = error instanceof Refusal ? error : new Refusal(-32603, "Skymote failed");
      this.#send(socket, { id, error: { code, message, ...(data === undefined ? {} : { data }) } });
    }
  }
  override async webSocketClose(socket: WebSocket) { await this.#left(socket); }
  override async webSocketError(socket: WebSocket) { await this.#left(socket); }
  /** The work goes on. If this does not get through, the next delivery finds nobody. */
  async #left(socket: WebSocket) {
    try { socket.close(); } catch { /* it is closed already */ }
    const { open } = this.#memory(socket);
    socket.serializeAttachment({ ready: false, open: [] } satisfies Memory);
    await Promise.all(open.map((id) => this.#session(id).unsubscribe(this.ctx.id.name!)));
  }

  // Calls from a session.

  /** `false` if nobody listens. */
  deliver(sessionId: string, updates: SessionUpdate[]): boolean {
    const socket = this.ctx.getWebSockets()[0];
    if (!socket || socket.readyState !== WebSocket.OPEN || !this.#memory(socket).open.includes(sessionId)) return false;
    for (const update of updates) this.#send(socket, { method: "session/update", params: { sessionId, update } });
    return true;
  }
  /** The session was deleted. */
  ended(sessionId: string) { const socket = this.ctx.getWebSockets()[0]; if (socket) this.#forget(socket, sessionId); }

  // Calls from the client.

  async #notified(socket: WebSocket, method: string, params: Params) {
    if (method !== "session/cancel" || !this.#memory(socket).ready) return;
    const id = params["sessionId"];
    if (typeof id === "string" && this.#memory(socket).open.includes(id)) await this.#session(id).cancel();
  }

  async #answer(socket: WebSocket, method: string, params: Params): Promise<unknown> {
    if (method === "initialize") {
      const version = params["protocolVersion"];
      if (typeof version !== "number") throw invalid("`protocolVersion` is missing");
      if (version < VERSION) throw new Refusal(-32022, "Skymote speaks only version 2", { requested: version, supported: [VERSION] });
      this.#remember(socket, { ready: true });
      return greeting;
    }
    if (!this.#memory(socket).ready) throw new Refusal(-32600, "The first request is `initialize`");
    const sessionId = () => { const id = params["sessionId"]; if (typeof id !== "string") throw invalid("`sessionId` is missing"); return id; };
    switch (method) {
      case "auth/status": return { state: "authenticated", accounts: [{ label: this.#user, active: true }] };
      case "session/list": return this.#list(params);
      case "session/new": return this.#new(socket, params);
      case "session/resume": return this.#resume(socket, sessionId(), params);
      case "session/prompt": return this.#prompt(socket, sessionId(), params);
      case "session/close": return this.#close(socket, sessionId());
      case "session/delete": { await this.#directory.delete(sessionId()); this.#forget(socket, sessionId()); return {}; }
      case "session/set_title": return this.#title(sessionId(), params["title"]);
      case PIN: {
        if (typeof params["pinned"] !== "boolean") throw invalid("`pinned` is missing");
        await this.#existing(sessionId()); await this.#directory.pin(sessionId(), params["pinned"]);
        return {};
      }
      default: throw new Refusal(-32601, `Skymote does not know \`${method.slice(0, 100)}\``);
    }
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
    place(params);
    this.#room(socket);
    const { id } = await this.#directory.create();
    await this.#watch(socket, id, false);
    return { sessionId: id };
  }

  async #resume(socket: WebSocket, id: string, params: Params) {
    place(params);
    const from = params["replayFrom"] as Params | null | undefined;
    if (from != null && from["type"] !== "start") throw invalid("Skymote can replay only from the start");
    const info = await this.#existing(id);
    if (!this.#memory(socket).open.includes(id)) this.#room(socket);
    await this.#watch(socket, id, from != null);
    this.deliver(id, [{ sessionUpdate: "session_info_update", title: info.title || null, updatedAt: time(info) }]);
    return {};
  }

  /** From now on the session's updates go to this connection. */
  async #watch(socket: WebSocket, id: string, replay: boolean) {
    const { open } = this.#memory(socket);
    if (!open.includes(id)) this.#remember(socket, { open: [...open, id] });
    try { if (!(await this.#session(id).subscribe(this.ctx.id.name!, replay))) throw unknownSession(id); } catch (error) { this.#forget(socket, id); throw error; }
  }

  async #prompt(socket: WebSocket, id: string, params: Params) {
    if (!this.#memory(socket).open.includes(id)) throw unknownSession(id);
    const given = params["idempotencyKey"];
    if (given != null && (typeof given !== "string" || given === "" || given.length > 255 || given.includes("\0") || !given.isWellFormed())) throw invalid("`idempotencyKey` has 1 to 255 characters");
    const blocks = params["prompt"], { text, links } = read(blocks), key = given as string | null | undefined ?? crypto.randomUUID();
    const title = (text.trim().split("\n")[0] ?? "").slice(0, 80);
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.#session(id).insert(text, { key, title, ...(links ? { blocks: blocks as ContentBlock[] } : {}) });
        if ("messageId" in result) return result;
        throw "refused" in result ? new Refusal(-32603, result.refused) : new Refusal(-32800, "The prompt was cancelled");
      } catch (error) {
        // The session may have restarted. The key makes it safe to ask again.
        if (error instanceof Refusal) throw error;
        console.error("prompt", error);
        // An error would say that the prompt is not in the conversation, and nobody knows that now.
        if (attempt === 2) throw new Lost();
        await new Promise((r) => setTimeout(r, 300 * 4 ** attempt));
      }
    }
  }

  async #close(socket: WebSocket, id: string) {
    if (this.#memory(socket).open.includes(id)) { await this.#session(id).close(this.ctx.id.name!); this.#forget(socket, id); }
    return {};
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
  #room(socket: WebSocket) { if (this.#memory(socket).open.length >= MAX_OPEN) throw new Refusal(-32603, `At most ${MAX_OPEN} sessions can be open. Close one first`); }
  #memory(socket: WebSocket): Memory { return socket.deserializeAttachment() as Memory; }
  #remember(socket: WebSocket, change: Partial<Memory>) { socket.serializeAttachment({ ...this.#memory(socket), ...change }); }
  #forget(socket: WebSocket, id: string) { this.#remember(socket, { open: this.#memory(socket).open.filter((o) => o !== id) }); }
  #send(socket: WebSocket, message: object) { try { socket.send(JSON.stringify({ jsonrpc: "2.0", ...message })); } catch { /* it is closing */ } }
  get #user() { return this.ctx.id.name!.slice(0, this.ctx.id.name!.lastIndexOf("/")); }
  get #directory() { return this.env.DIRECTORY.getByName(this.#user); }
  #session(id: string) { return this.env.SESSION.getByName(`${this.#user}/${id}`); }
}

/** It is not known whether a prompt arrived. */
class Lost extends Error {}

const time = (s: SessionInfo) => new Date(s.updatedAt).toISOString();
const isAbsolute = (path: unknown): path is string => typeof path === "string" && path.startsWith("/");
const isRoot = (path: string) => /^\/+$/.test(path);

function place(params: Params) {
  const { cwd, additionalDirectories, mcpServers } = params;
  if (!isAbsolute(cwd)) throw invalid("`cwd` is not an absolute path");
  if (!isRoot(cwd)) throw invalid("A session of Skymote has only the directory `/`");
  if (Array.isArray(additionalDirectories) && additionalDirectories.length) throw invalid("Skymote has no other directories");
  if (Array.isArray(mcpServers) && mcpServers.length) throw invalid("Skymote does not connect to MCP servers");
}

/** What the model gets. Links are never opened. */
function read(blocks: unknown): { text: string; links: boolean } {
  if (!Array.isArray(blocks) || blocks.length === 0) throw invalid("`prompt` is empty");
  let links = false;
  const parts = blocks.map((b: Params) => {
    if (b?.["type"] === "text" && typeof b["text"] === "string") return b["text"];
    if (b?.["type"] === "resource_link" && typeof b["uri"] === "string" && typeof b["name"] === "string") { links = true; return `[${b["name"].replace(/[[\]]/g, "")}](${b["uri"]})`; }
    throw invalid("Skymote takes only text and links");
  });
  // Several blocks are kept as they are, so that a replay shows what was sent.
  return { text: parts.join(links ? "\n" : ""), links: links || blocks.length > 1 };
}

import assert from "node:assert/strict";
import { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { base, raw, until } from "./server.ts";

export type Message = Record<string, any>;
const guards = Object.entries(SessionUpdate).filter(([name]) => name !== "isCustom").map(([, guard]) => guard as (u: unknown) => boolean);

/** A client that remembers everything it was told, in order. */
export class Client {
  request?: (m: Message) => boolean;
  readonly log: Message[] = []; reads = true; #next = 0; #closed: number | undefined; readonly #socket: WebSocket; readonly name!: string;
  private constructor(socket: WebSocket) { this.#socket = socket; socket.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.method && m.id !== undefined) { if (this.request?.(m)) return; if (this.reads) this.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown" } }); } else this.log.push(m); }; socket.onclose = (e) => { this.#closed = e.code; }; }
  static async open(greet = true, token = "test-token") {
    const socket = new WebSocket(`${base.replace("http", "ws")}/acp`, { headers: { authorization: `Bearer ${token}` } } as never), client = new Client(socket);
    await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
    (client as { name: string }).name = encodeURIComponent(await raw("connection/x/name"));
    if (greet) assert.equal((await client.ask("initialize", { protocolVersion: 2, info: { name: "test", version: "1" } }))["result"].protocolVersion, 2);
    return client;
  }
  send(message: unknown) { this.#socket.send(typeof message === "string" ? message : JSON.stringify(message)); }
  begin(method: string, params: unknown = {}) { const id = ++this.#next; this.send({ jsonrpc: "2.0", id, method, params }); return id; }
  reply(id: number | null, ms?: number) { return until(`reply to ${id}`, async () => this.log.find((m) => m["id"] === id && !m["method"]), ms); }
  ask(method: string, params: unknown = {}) { return this.reply(this.begin(method, params)); }
  async new() { return (await this.ask("session/new", { cwd: "/" }))["result"].sessionId as string; }
  prompt(sessionId: string, text: string, idempotencyKey?: string) { return this.begin("session/prompt", { sessionId, prompt: [{ type: "text", text }], ...(idempotencyKey ? { idempotencyKey } : {}) }); }
  updates(sessionId: string, from = 0) { return this.log.slice(from).filter((m) => m["method"] === "session/update" && m["params"].sessionId === sessionId).map((m) => { const u = m["params"].update; assert.ok(guards.some((g) => g(u)), `not valid: ${JSON.stringify(u)}`); return u as Message; }); }
  idle(sessionId: string, from = 0) { return until("idle", async () => this.updates(sessionId, from).findLast((u) => u["sessionUpdate"] === "state_update" && u["state"] === "idle" && u["stopReason"])); }
  /** The messages as a client shows them after all updates. */
  view(sessionId: string, from = 0) { return view(this.updates(sessionId, from)); }
  get closed() { return this.#closed; }
  async close() { this.#socket.close(); await until("close", async () => this.#closed !== undefined); }
}
export function view(updates: Message[]) {
  const items = new Map<string, Message>();
  const text = (blocks: any[]) => blocks.map((b) => b.text ?? b.uri).join("");
  for (const u of updates) {
    if (/_message$|_thought$/.test(u["sessionUpdate"])) items.set(`${u["sessionUpdate"]} ${u["messageId"]}`, { text: text(u["content"]) });
    else if (/_(message|thought)_chunk$/.test(u["sessionUpdate"])) { const i = items.get(`${u["sessionUpdate"].slice(0, -6)} ${u["messageId"]}`); assert.ok(i, "a chunk of nothing"); i["text"] += u["content"].text; }
    else if (u["sessionUpdate"] === "tool_call_update") items.set(`tool ${u["toolCallId"]}`, { ...items.get(`tool ${u["toolCallId"]}`), ...u });
  }
  return [...items].map(([id, item]) => ({ id, ...item }) as Message);
}

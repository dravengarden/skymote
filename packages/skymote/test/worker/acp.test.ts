import assert from "node:assert/strict"; import { test } from "node:test";
import { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { answer, api, base, raw, sleep, start, until } from "./server.ts";

type Message = Record<string, any>;
const guards = Object.entries(SessionUpdate).filter(([name]) => name !== "isCustom").map(([, guard]) => guard as (u: unknown) => boolean);

/** A client that remembers everything it was told, in order. */
class Client {
  readonly log: Message[] = []; reads = true; #next = 0; #closed: number | undefined; readonly #socket: WebSocket; readonly name!: string;
  private constructor(socket: WebSocket) { this.#socket = socket; socket.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.method && m.id !== undefined) { if (this.reads) this.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown" } }); } else this.log.push(m); }; socket.onclose = (e) => { this.#closed = e.code; }; }
  static async open(greet = true) {
    const socket = new WebSocket(`${base.replace("http", "ws")}/acp`, { headers: { authorization: "Bearer test-token" } } as never), client = new Client(socket);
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
function view(updates: Message[]) {
  const items = new Map<string, Message>();
  const text = (blocks: any[]) => blocks.map((b) => b.text ?? b.uri).join("");
  for (const u of updates) {
    if (/_message$|_thought$/.test(u["sessionUpdate"])) items.set(`${u["sessionUpdate"]} ${u["messageId"]}`, { text: text(u["content"]) });
    else if (/_(message|thought)_chunk$/.test(u["sessionUpdate"])) { const i = items.get(`${u["sessionUpdate"].slice(0, -6)} ${u["messageId"]}`); assert.ok(i, "a chunk of nothing"); i["text"] += u["content"].text; }
    else if (u["sessionUpdate"] === "tool_call_update") items.set(`tool ${u["toolCallId"]}`, { ...items.get(`tool ${u["toolCallId"]}`), ...u });
  }
  return [...items].map(([id, item]) => ({ id, ...item }) as Message);
}

test("the token is checked before anything else, and the handshake comes first", async () => {
  assert.equal((await api("GET", "/acp", undefined, "wrong")).status, 401); assert.equal((await api("GET", "/acp")).status, 426);
  const c = await Client.open(false); assert.equal((await c.ask("session/list"))["error"].code, -32600);
  const old = await c.ask("initialize", { protocolVersion: 1, info: {} }); assert.equal(old["error"].code, -32022); assert.deepEqual(old["error"].data, { requested: 1, supported: [2] });
  c.send("no json"); assert.equal((await c.reply(null))["error"].code, -32700);
  assert.equal((await c.ask("initialize", { protocolVersion: 3, info: {} }))["result"].protocolVersion, 2);
  assert.equal((await c.ask("nonsense"))["error"].code, -32601); assert.equal((await c.ask("auth/status"))["result"].accounts[0].label, "draven");
  for (const p of [{ cwd: "home" }, { cwd: "/home" }, { cwd: "/", mcpServers: [{}] }, {}]) assert.equal((await c.ask("session/new", p))["error"].code, -32602, JSON.stringify(p));
  const gone = crypto.randomUUID(), missing = await c.ask("session/resume", { sessionId: gone, cwd: "/" }); assert.equal(missing["error"].code, -32002); assert.equal(missing["error"].data.sessionId, gone);
  assert.deepEqual((await raw(`session/${gone}/stored`)).tables, []); await c.close();
});

test("a new session: listed from its first prompt, with a script and links; the replay is the same", async () => {
  const c = await Client.open(), id = await c.new();
  assert.ok(!(await c.ask("session/list"))["result"].sessions.some((s: any) => s.sessionId === id)); assert.equal((await c.ask("session/list", { cwd: "/home" }))["result"].sessions.length, 0);
  const script = `// Look around\nawait tools.sandbox_create({ id: "a" }); return (await tools.sandbox_exec({ id: "a", command: "sleep 1 && echo done" })).stdout`;
  const first = await c.reply(c.prompt(id, `RUN\n${script}`)); assert.equal((await c.idle(id))["stopReason"], "end_turn");
  const states = c.updates(id).filter((u) => u["sessionUpdate"] === "state_update").map((u) => u["state"]); assert.deepEqual(states, ["idle", "running", "idle"]);
  const items = c.view(id); assert.deepEqual(items.map((i) => i["id"].split(" ")[0]), ["user_message", "tool", "agent_message"]); assert.equal(items[0]!["id"], `user_message ${first["result"].messageId}`);
  assert.equal(items[1]!["title"], "Look around"); assert.equal(items[1]!["status"], "completed"); assert.match(items[1]!["content"][1].content.text, /done/);
  assert.ok(c.updates(id).some((u) => /sandbox_exec `sleep 1/.test(u["content"]?.[1]?.content?.text ?? "")), "no progress was shown");
  const from = c.log.length, link = { type: "resource_link", name: "notes", uri: "https://example.org/n" };
  await c.ask("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "see" }, link] }); await c.idle(id, from); assert.equal(c.view(id, from).at(-1)!["text"], "see\n[notes](https://example.org/n)");
  assert.equal((await c.ask("session/prompt", { sessionId: id, prompt: [{ type: "image", data: "", mimeType: "image/png" }] }))["error"].code, -32602);
  const d = await Client.open(); await d.ask("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "start" } });
  const plain = (v: Message[]) => v.map((i) => ({ id: i["id"], text: i["text"], status: i["status"], content: i["content"] }));
  assert.deepEqual(plain(d.view(id)), plain(c.view(id))); assert.deepEqual(d.updates(id).find((u) => u["content"]?.length === 2 && u["messageId"])!["content"][1], link);
  const listed = (await d.ask("session/list"))["result"].sessions.find((s: any) => s.sessionId === id); assert.equal(listed.title, "RUN"); assert.ok(Date.parse(listed.updatedAt) > 0);
  assert.equal((await d.ask("session/set_title", { sessionId: id, title: "  Better " }))["result"].title, "Better"); await until("title", async () => c.updates(id).some((u) => u["title"] === "Better"));
  assert.equal((await d.ask("session/set_title", { sessionId: id, title: " " }))["error"].code, -32602); assert.equal((await d.ask("session/list", { cursor: "x" }))["error"].code, -32602);
  await d.ask("_skymote/pin", { sessionId: id, pinned: true }); assert.equal((await d.ask("session/list"))["result"].sessions.find((s: any) => s.sessionId === id)._meta["skymote/pinned"], true);
  await c.close(); await d.close(); await until("unsubscribed", async () => (await raw(`session/${id}/subscribers`)).length === 0);
});

test("a held prompt: answered at its insertion, known by its key also after a restart", async () => {
  const c = await Client.open(), id = await c.new(), work = `RUN\nawait tools.sandbox_create({ id: "a" }); return (await tools.sandbox_exec({ id: "a", command: "sleep 5 && echo slept" })).stdout`;
  const one = c.prompt(id, work, "one"); await until("command", async () => (await raw(`session/${id}/calls`)).length === 2);
  const two = c.prompt(id, "held", "two"), twice = c.prompt(id, "held", "two"); await sleep(1000); assert.ok(!c.log.some((m) => m["id"] === two || m["id"] === twice), "answered before it was inserted");
  await raw(`session/${id}/restart`); // the connection asks again with the key
  const [a, b] = [await c.reply(two), await c.reply(twice)]; assert.ok(a["result"], JSON.stringify(a)); assert.deepEqual(a["result"], b["result"]);
  assert.match((await c.reply(one))["result"].messageId, /^e\d+$/); await until("end", async () => c.view(id).at(-1)?.["text"] === "held" && c.view(id).at(-1)!["id"].startsWith("agent"));
  await c.idle(id, c.log.length - 3); assert.equal(c.view(id).filter((i) => i["id"].startsWith("user") && i["text"] === "held").length, 1); assert.equal(c.view(id).find((i) => i["text"] === "held")!["id"], `user_message ${a["result"].messageId}`);
  await c.close(); await raw(`session/${id}/restart`); await sleep(300);
  const d = await Client.open(); await d.ask("session/resume", { sessionId: id, cwd: "/" }); assert.deepEqual((await d.reply(d.prompt(id, "held", "two")))["result"], a["result"]); assert.deepEqual((await d.reply(d.prompt(id, work, "one")))["result"], (await c.reply(one))["result"]);
  assert.equal((await api("GET", `/sessions/${id}`))["entries"].filter((e: any) => e.role === "user").length, 2); await d.close();
});

test("a connection that breaks does not double a prompt, and the key is not cut", async () => {
  const c = await Client.open(), id = await c.new(), key = "k".repeat(254);
  c.prompt(id, "once", key + "1"); await c.close();
  const d = await Client.open(); await d.ask("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "start" } }); await d.reply(d.prompt(id, "once", key + "1")); await d.reply(d.prompt(id, "other", key + "2"));
  assert.equal((await d.reply(d.prompt(id, "x", key + "12")))["error"].code, -32602);
  await until("both", async () => (await api("GET", `/sessions/${id}`))["entries"].filter((e: any) => e.role === "assistant").length === 2); assert.deepEqual((await api("GET", `/sessions/${id}`))["entries"].filter((e: any) => e.role === "user").map((e: any) => e.text), ["once", "other"]); await d.close();
});

test("cancel ends the work and drops what waits; other ends are told apart", async () => {
  const c = await Client.open(), id = await c.new(), work = `RUN\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_exec({ id: "a", command: "sleep 100" })`;
  c.prompt(id, work); await until("command", async () => (await raw(`session/${id}/calls`)).length === 2); const held = c.prompt(id, "held"); c.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: id } }); const later = c.prompt(id, "later");
  assert.equal((await c.reply(held))["error"].code, -32800); assert.ok((await c.reply(later))["result"]); assert.ok(c.updates(id).some((u) => u["stopReason"] === "cancelled")); await until("later", async () => c.view(id).at(-1)?.["text"] === "later" && c.updates(id).at(-1)!["state"] === "idle");
  assert.ok(!c.view(id).some((i) => i["text"] === "held")); assert.ok(c.view(id).filter((i) => i["id"].startsWith("tool")).every((i) => ["failed", "cancelled"].includes(i["status"])));
  let from = c.log.length; await c.reply(c.prompt(id, "FAIL")); const failed = await until("failure", async () => c.updates(id, from).find((u) => u["stopReason"] === "error"), 90_000); assert.match(failed["error"].message, /the model is gone/);
  from = c.log.length; await c.reply(c.prompt(id, "LOOP")); assert.equal((await c.idle(id, from))["stopReason"], "max_turn_requests");
  from = c.log.length; await c.reply(c.prompt(id, "THINK")); await c.idle(id, from); assert.deepEqual(c.view(id, from).map((i) => i["text"]), ["THINK", "hmm", "thought"]); await c.close();
});

test("close and delete reach everyone who watches", async () => {
  const c = await Client.open(), id = await c.new(), work = `RUN\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_exec({ id: "a", command: "sleep 100" })`;
  const d = await Client.open(); await d.ask("session/resume", { sessionId: id, cwd: "/" });
  await c.reply(c.prompt(id, work)); await until("both see it", async () => d.view(id).some((i) => i["status"] === "in_progress")); await c.ask("session/close", { sessionId: id });
  assert.equal(c.updates(id).at(-1)!["stopReason"], "cancelled"); assert.equal((await d.idle(id))["stopReason"], "cancelled"); assert.equal((await c.reply(c.prompt(id, "x")))["error"].code, -32002);
  const n = c.log.length; await d.reply(d.prompt(id, "still here")); await until("answer", async () => d.view(id).at(-1)?.["text"] === "still here"); assert.equal(c.updates(id, n).length, 0);
  await d.reply(d.prompt(id, work.replace("sleep 100", "sleep 99"))); await until("work", async () => d.view(id).at(-1)?.["status"] === "in_progress"); assert.deepEqual((await c.ask("session/delete", { sessionId: id }))["result"], {});
  assert.equal(d.updates(id).at(-1)!["stopReason"], "cancelled"); assert.equal((await d.reply(d.prompt(id, "x")))["error"].code, -32002); assert.ok((await c.ask("session/delete", { sessionId: id }))["result"]); await sleep(1000); assert.deepEqual(await raw(`session/${id}/stored`), { tables: [], alarm: null }); await c.close(); await d.close();
});

test("a replay of several pages while the session works loses nothing", async () => {
  const id = await start("0"); await answer(id);
  for (let i = 1; i < 60; i++) { await api("POST", `/sessions/${id}`, { text: String(i) }); if (i % 10 === 0) await until("round", async () => (await api("GET", `/sessions/${id}`))["busy"] === false); }
  await until("all", async () => { const s = await api("GET", `/sessions/${id}`); return s["busy"] === false && s["entries"].at(-1).text === "59"; });
  await api("POST", `/sessions/${id}`, { text: `RUN\nawait tools.sandbox_create({ id: "a" }); return (await tools.sandbox_exec({ id: "a", command: "sleep 3" })).exitCode` }); await until("command", async () => (await raw(`session/${id}/calls`)).length === 2); await api("POST", `/sessions/${id}`, { text: "last" });
  const c = await Client.open(), end = async () => c.view(id).at(-1)?.["text"] === "last" && c.updates(id).findLast((u) => u["state"])!["state"] === "idle"; await c.ask("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "start" } }); assert.ok(!(await end())); await until("end", end);
  for (const who of ["user", "agent"]) { const said = c.view(id).filter((i) => i["id"].startsWith(who)).map((i) => i["text"]); assert.equal(said.length, 62); assert.deepEqual([...said.slice(0, 60), said[61]], [...Array.from({ length: 60 }, (_, i) => String(i)), "last"]); }
  const all = c.updates(id); assert.equal(all.filter((u) => u["sessionUpdate"] === "replay_complete").length, 1); assert.equal(all[all.findIndex((u) => u["sessionUpdate"] === "replay_complete") + 1]!["sessionUpdate"], "state_update"); await c.close();
});

test("updates arrive after both objects slept", async () => {
  const c = await Client.open(), id = await c.new(); await c.reply(c.prompt(id, "hello")); await c.idle(id); await sleep(500);
  const boots = async () => [await raw(`connection/${c.name}/boot`), await raw(`session/${id}/boot`)], awake = await boots(), from = c.log.length; await sleep(25_000);
  await api("POST", `/sessions/${id}`, { text: "good morning" }); await until("update", async () => c.view(id, from).some((i) => i["id"].startsWith("agent") && i["text"] === "good morning")); await c.idle(id, from);
  const now = await boots(); assert.notEqual(now[0], awake[0], "the connection stayed in memory"); assert.notEqual(now[1], awake[1], "the session stayed in memory");
  assert.ok((await c.reply(c.prompt(id, "and again")))["result"]); assert.equal(await raw(`connection/${c.name}/stored`), 0); await c.close();
});

test("a session without a prompt is not kept", async () => {
  const c = await Client.open(), id = await c.new(); assert.ok((await raw("directory/x/age", id, 23 * 3_600_000)).at > Date.now()); assert.equal(await raw("directory/x/age", id, 2 * 3_600_000), "gone");
  await until("erased", async () => (await raw(`session/${id}/stored`)).tables.length === 0); await c.close();
});

test("a prompt over HTTP makes a new session an ordinary one", async () => {
  const c = await Client.open(), id = await c.new(); await api("POST", `/sessions/${id}`, { text: "from outside" }); await c.idle(id); assert.equal(c.view(id).at(-1)!["text"], "from outside");
  assert.equal((await c.ask("session/list"))["result"].sessions.find((s: any) => s.sessionId === id).title, "from outside"); assert.ok((await raw("directory/x/age", id, 48 * 3_600_000)).at > Date.now()); await c.close();
});

test("the end of a run arrives also if the session restarts before it is delivered", async () => {
  const c = await Client.open(), id = await c.new(); await c.reply(c.prompt(id, "one")); await c.idle(id); const from = c.log.length;
  await raw(`connection/${c.name}/break`, true); await api("POST", `/sessions/${id}`, { text: "two" }); await answer(id); await sleep(300); await raw(`session/${id}/restart`); await sleep(300); await raw(`connection/${c.name}/break`, false);
  await api("GET", `/sessions/${id}`); assert.equal((await c.idle(id, from))["stopReason"], "end_turn"); assert.deepEqual(c.view(id, from).map((i) => i["text"]), ["two", "two"]); await c.close();
});

test("a client that cannot be told is dropped, and a replay that fails is an error", async () => {
  const c = await Client.open(), id = await c.new(); await c.reply(c.prompt(id, "one")); await c.idle(id);
  const d = await Client.open(); await raw(`connection/${d.name}/break`, true); const r = d.begin("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "start" } });
  await until("the end", async () => d.closed === 1011 || d.log.some((m) => m["id"] === r && m["error"])); assert.ok(!d.log.some((m) => m["id"] === r && m["result"])); await raw(`connection/${d.name}/break`, false);
  await c.close();
});

test("a prompt that was stopped before it arrived does not run", async () => {
  const c = await Client.open(), id = await c.new(); await c.reply(c.prompt(id, "one")); await c.idle(id);
  await raw(`session/${id}/failAt`, "insert"); const p = c.prompt(id, "never"); await sleep(100); c.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: id } }); await sleep(50); await raw(`session/${id}/failAt`, "");
  assert.equal((await c.reply(p))["error"].code, -32800); await sleep(500); assert.ok(!(await api("GET", `/sessions/${id}`))["entries"].some((e: any) => e.text === "never")); await c.close();
});

test("a session opened twice at once stays open, and the limit holds for many at once", async () => {
  const c = await Client.open(), id = await c.new(); await c.reply(c.prompt(id, "one")); await c.idle(id);
  const d = await Client.open(), both = [d.begin("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "start" } }), d.begin("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "start" } })];
  for (const b of both) assert.ok((await d.reply(b))["result"]); await d.reply(d.prompt(id, "two")); await d.idle(id);
  const many = Array.from({ length: 40 }, () => d.begin("session/new", { cwd: "/" })), results = []; for (const m of many) results.push(await d.reply(m)); assert.equal(results.filter((r) => r["result"]).length, 31); await c.close(); await d.close();
});

test("prompts keep only what is known, and only so much of it", async () => {
  const c = await Client.open(), id = await c.new(), link = { type: "resource_link", name: "n", uri: "https://example.org", title: "T" };
  assert.equal((await c.ask("session/prompt", { sessionId: id, prompt: [link, { ...link, description: "x".repeat(600_000) }] }))["error"].code, -32602);
  await c.ask("session/prompt", { sessionId: id, prompt: [{ ...link, _meta: { big: "x".repeat(600_000) }, other: 1 }] }); await c.idle(id);
  const d = await Client.open(); await d.ask("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "start" } }); assert.deepEqual(d.updates(id)[0]!["content"], [link]); await c.close(); await d.close();
});

test("a client that does not read is dropped instead of filling the memory; one that does gets everything", async () => {
  const c = await Client.open(), id = await c.new(); for (let i = 0; i < 8; i++) { const from = c.log.length; await c.reply(c.prompt(id, `${i} ${"x".repeat(150_000)}`)); await c.idle(id, from); }
  const d = await Client.open(); assert.ok((await d.ask("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "start" } }))["result"]); assert.equal(d.view(id).filter((i) => i["id"].startsWith("user")).length, 8);
  const slow = await Client.open(); slow.reads = false; slow.begin("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "start" } }); await until("the drop", async () => slow.closed === 1011, 40_000);
  assert.ok(slow.updates(id).length < d.updates(id).length); await c.close(); await d.close();
});

test("cancel right after the first prompt stops it", async () => {
  const c = await Client.open();
  for (let i = 0; i < 4; i++) { const id = await c.new(), from = c.log.length; c.prompt(id, `RUN\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_exec({ id: "a", command: "sleep 100" })`); c.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: id } }); assert.equal((await c.idle(id, from))["stopReason"], "cancelled"); }
  await c.close();
});

test("close does not wait for the next work of somebody else, and everyone learns of the stop", async () => {
  const c = await Client.open(), id = await c.new(), work = (n: number) => `RUN\nawait tools.sandbox_create({ id: "a${n}" }); await tools.sandbox_exec({ id: "a${n}", command: "sleep ${n}" })`;
  const d = await Client.open(); await d.ask("session/resume", { sessionId: id, cwd: "/" }); await c.reply(c.prompt(id, work(100))); await until("command", async () => (await raw(`session/${id}/calls`)).length === 2);
  const t = Date.now(), closing = c.begin("session/close", { sessionId: id }); await sleep(20); d.prompt(id, work(12)); assert.ok((await c.reply(closing))["result"]); assert.ok(Date.now() - t < 6000, `it took ${Date.now() - t} ms`);
  for (const x of [c, d]) assert.ok(x.updates(id).some((u) => u["stopReason"] === "cancelled")); const n = c.log.length; assert.equal((await d.idle(id, d.log.length))["stopReason"], "end_turn"); assert.equal(c.updates(id, n).length, 0); await c.close(); await d.close();
});

test("without a budget a prompt is refused, and the session stays new", async () => {
  const c = await Client.open(), id = await c.new(); for (const [budget, says] of [[[{ window: "24h", usd: 0 }], /Out of budget|failed before/], ["nonsense", /failed before/]] as const) { await raw("directory/x/budget", budget); assert.match((await c.reply(c.prompt(id, "x")))["error"].message, says); }
  await raw("directory/x/budget", null); assert.ok(!(await c.ask("session/list"))["result"].sessions.some((s: any) => s.sessionId === id)); await c.reply(c.prompt(id, "y")); assert.equal((await c.idle(id))["stopReason"], "end_turn"); await c.close();
});

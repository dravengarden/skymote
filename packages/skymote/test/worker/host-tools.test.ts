import assert from "node:assert/strict";
import { test } from "node:test";
import { claimsFor, signed, testKey } from "../tokens.ts";
import { Client, type Message } from "./client.ts";
import { api, base, output, raw, sleep, until } from "./server.ts";

const key = await testKey();
const token = (sid: string, over: object = {}) => signed(key, claimsFor({ aud: base, sub: "draven", sid, ...over }));
const place = { cwd: "/", mcpServers: ["books", "weather"].map(name => ({ type: "acp", name, serverId: name + "-id" })) };
const typed = { type: "object", properties: { count: { type: "integer" } }, required: ["count"] };
const good = { content: [], structuredContent: { count: 42 } };
function respond(c: Client, m: Message, result: unknown) { c.send({ jsonrpc: "2.0", id: m.id, result: { result } }); }
async function provider(sid: string, over: object = {}) {
  const c = await Client.open(true, await token(sid, over)), calls: Message[] = [];
  const state = { c, calls, lists: [] as Message[], name: "find", read: true, list: true };
  c.request = m => {
    if (m.method !== "mcp/message") return false;
    const p = m.params;
    assert.equal(p._meta, undefined);
    assert.equal(p.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    assert.deepEqual(p.params._meta["io.modelcontextprotocol/clientCapabilities"], {});
    if (p.method === "tools/list") {
      state.lists.push(m);
      assert.equal(p.sessionId, undefined);
      const books = p.serverId === "books-id";
      if (state.list) respond(c, m, { tools: [{ name: books ? state.name : "now", inputSchema: { type: "object", properties: { q: { type: "string" } } }, ...(books && { outputSchema: typed }), annotations: { readOnlyHint: state.read } }] });
    } else calls.push(m);
    return true;
  };
  return state;
}
const create = async (c: Client) => (await c.ask("session/new", place)).result.sessionId as string;
const next = (calls: Message[], n = 0) => until("tool request", async () => calls[n], 5000);
const run = async (c: Client, id: string, code: string) => {
  const from = c.log.length;
  await c.reply(c.prompt(id, "RUN\n" + code));
  await c.idle(id, from);
  return c.view(id, from).at(-1)?.["text"] as string;
};
const find = "return await tools.books__find({})";
test("new lists both servers and the first script sees both", async () => {
  const { c, calls } = await provider("first"), id = await create(c);
  const result = run(c, id, "return [await tools.books__find({}), await tools.weather__now({})]");
  const first = await Promise.race([next(calls), result.then(t => { throw new Error(t); })]);
  assert.equal(first.params.sessionId, id);
  respond(c, first, good);
  respond(c, await next(calls, 1), { content: [{ type: "text", text: "sunny" }] });
  assert.match(await result, /42.*sunny/s);
});

const resume = (c: Client, sessionId: string) => c.ask("session/resume", { ...place, sessionId });
const stored = (sid: string, id: string, method: string) => raw("hosted/" + sid + "/" + id + "/" + method);
const cancelled = (c: Client, m: Message) => until("cancel", async () => c.log.find(r => r.method === "$/cancel_request" && r.params.requestId === m.id), 3000);
test("only listed hosts with read-only servers get the capability", async () => {
  const { c } = await provider("disabled");
  await raw("connection/" + c.name + "/disable");
  for (const client of [c, await Client.open(), await Client.open(true, await token("other", { iss: "second" }))]) {
    assert.equal((await client.ask("initialize", { protocolVersion: 2 })).result.capabilities.session.mcp, undefined);
    assert.equal((await client.ask("session/new", place)).error.code, -32602);
  }
  const p = await provider("write");
  assert.deepEqual((await p.c.ask("initialize", { protocolVersion: 2 })).result.capabilities.session.mcp.acp, {});
  p.read = false;
  assert.equal((await p.c.ask("session/new", place)).error.code, -32602);
});

test("at most two, foreign and repeated replies ignored, size checked", async () => {
  const { c, calls } = await provider("parallel"), id = await create(c), other = await provider("foreign");
  const result = run(c, id, "return await Promise.all([1,2,3].map(async () => (await tools.books__find({})).count))");
  const first = await next(calls), second = await next(calls, 1);
  const wrong = { ...good, structuredContent: { count: 999 } };
  respond(other.c, first, wrong);
  await sleep(200);
  assert.equal(calls.length, 2);
  respond(c, first, good); respond(c, first, wrong);
  respond(c, await next(calls, 2), good); respond(c, second, good);
  assert.match(await result, /42\D+42\D+42/);
  const large = run(c, id, find);
  respond(c, await next(calls, 3), { ...good, data: "x".repeat(262144) });
  assert.match(await large, /too_large/);
});

test("leaving fails pending and subsequent reads immediately, no replay", async () => {
  const { c, calls } = await provider("leave"), id = await create(c), watch = await provider("leave");
  await resume(watch.c, id); await resume(c, id);
  const result = run(watch.c, id, find);
  await next(calls);
  const at = Date.now();
  await c.close();
  assert.match(await result, /unreachable/);
  assert.ok(Date.now() - at < 1000);
  const before = Date.now();
  assert.match(await run(watch.c, id, find), /unreachable/);
  assert.ok(Date.now() - before < 1000);
  await resume(watch.c, id);
  await sleep(200);
  assert.equal(watch.calls.length, 0);
});

test("takeover cancels the old client, resume without a server withdraws it", async () => {
  const { c, calls } = await provider("take"), id = await create(c), other = await provider("take");
  const result = run(c, id, find), m = await next(calls);
  await resume(other.c, id);
  respond(c, m, good);
  assert.match(await result, /unreachable/);
  const again = run(c, id, find);
  respond(other.c, await next(other.calls), good);
  assert.match(await again, /42/);
  await c.ask("session/resume", { cwd: "/", sessionId: id });
  assert.doesNotMatch(await run(c, id, find), /42/);
  assert.equal(other.calls.length, 1);
});

test("changed definitions wait for the next run, including after a restart", async () => {
  const p = await provider("change"), { c, calls } = p, id = await create(c);
  const result = run(c, id, "try { await tools.books__find({}) } catch {} " + find);
  await next(calls); p.name = "search";
  await resume(c, id);
  assert.match(await result, /incompatible/);
  await stored("change", id, "restart"); await sleep(300);
  const again = run(c, id, "return await tools.books__search({})");
  const m = await next(calls, 1);
  assert.equal(m.params.params.name, "search");
  await stored("change", id, "restart");
  await sleep(300); await stored("change", id, "entries");
  const replay = await until("replay", async () => calls[2], 15000);
  assert.notEqual(m.id, replay.id);
  respond(c, replay, good);
  assert.match(await again, /42/);
  const rows = await stored("change", id, "records");
  assert.equal(rows.filter((r: Message) => r.tool === "search").length, 1);
});

test("removal during a read discards its answer and stops more requests", async () => {
  const { c, calls } = await provider("remove"), id = await create(c);
  const result = run(c, id, find), m = await next(calls);
  await raw("connection/" + c.name + "/disable");
  respond(c, m, good);
  assert.match(await result, /unreachable/);
  assert.match(await run(c, id, find), /unreachable/);
  assert.equal(calls.length, 1);
});

test("close and both forms of deletion cancel the request", async () => {
  for (const how of ["close", "delete", "host"]) {
    const { c, calls } = await provider(how), id = await create(c);
    c.prompt(id, "RUN\n" + find);
    const m = await next(calls);
    if (how === "host") assert.equal((await api("DELETE", "/host/session", undefined, await token(how))).status, 200);
    else assert.ok((await c.ask("session/" + how, { sessionId: id })).result);
    await cancelled(c, m);
  }
});

test("arguments, errors and results stay out of logs and errors", async () => {
  const { c, calls } = await provider("private"), id = await create(c), marker = "PRIVATE_MARK_123";
  const result = run(c, id, 'return await tools.books__find({ q: "' + marker + '" })');
  const m = await next(calls);
  assert.equal(m.params.params.arguments.q, marker);
  c.send({ id: m.id, jsonrpc: "2.0", result: { error: { code: -32602, message: marker } } });
  const text = await result;
  assert.match(text, /bad_arguments/); assert.ok(!text.includes(marker));
  const wrong = run(c, id, find);
  respond(c, await next(calls, 1), { ...good, structuredContent: { count: marker } });
  const bad = await wrong;
  assert.match(bad, /unexpected_result/); assert.ok(!bad.includes(marker));
  assert.ok(!JSON.stringify(await stored("private", id, "records")).includes(marker));
  const successful = run(c, id, "return (await tools.weather__now({})).content.length");
  respond(c, await next(calls, 2), { content: [{ type: "text", text: marker }] });
  assert.match(await successful, /1/);
  const invalid = await run(c, id, 'return await tools.books__find({ q: { text: "' + marker + '" } })');
  assert.match(invalid, /bad_arguments/);
  assert.ok(!invalid.includes(marker));
  assert.ok(!output().includes(marker));
});

test("expiry during a read ends it even without an answer", async () => {
  const watcher = await provider("expire"), id = await create(watcher.c);
  const exp = Math.floor(Date.now() / 1000) + 3;
  const { c, calls } = await provider("expire", { exp });
  await resume(c, id);
  const result = run(watcher.c, id, find);
  await next(calls);
  assert.match(await result, /unreachable/);
  assert.ok(Date.now() >= exp * 1000);
  assert.equal(calls.length, 1);
  await until("expired", async () => c.closed === 4401, 3000);
});

test("list and call deadlines, late answer, and sleeping after a read", async () => {
  const idle = await provider("sleeping"), asleep = await create(idle.c);
  const completed = run(idle.c, asleep, find);
  respond(idle.c, await next(idle.calls), good);
  assert.match(await completed, /42/);
  const boot = await stored("sleeping", asleep, "boot");

  const silent = await provider("silentList");
  silent.list = false;
  const { c, calls } = await provider("late"), id = await create(c);
  const start = Date.now(), list = silent.c.ask("session/new", place), result = run(c, id, find);
  const m = await next(calls);
  assert.equal((await list).error.code, -32602);
  assert.ok(Date.now() - start >= 9900 && Date.now() - start < 12000);
  assert.ok((await silent.c.new()).length);
  assert.match(await result, /timeout/);
  assert.ok(Date.now() - start >= 29900 && Date.now() - start < 33000);
  await cancelled(c, m);
  respond(c, m, good);
  assert.equal((await stored("late", id, "records"))[0].outcome, "timeout");
  assert.notEqual(await stored("sleeping", asleep, "boot"), boot);
});

test("another sid cannot discover or change a session offering tools", async () => {
  const owner = await provider("own"), other = await provider("outside"), id = await create(owner.c);
  owner.c.prompt(id, "hello");
  await owner.c.idle(id);
  const c = other.c;
  assert.deepEqual((await c.ask("session/list")).result.sessions, []);
  for (const [method, params] of [
    ["session/resume", place], ["session/prompt", { prompt: [{ type: "text", text: "other" }] }],
    ["session/set_title", { title: "other" }], ["_skymote/pin", { pinned: true }],
  ] as const) assert.equal((await c.ask(method, { sessionId: id, ...params })).error.code, -32002);
  await c.ask("session/delete", { sessionId: id });
  assert.equal((await api("GET", "/sessions/" + id, undefined, await token("outside"))).status, 403);
  assert.equal((await owner.c.ask("session/list")).result.sessions[0].sessionId, id);
  assert.equal(other.calls.length, 0);
});

test("cancelling a script cancels the read on the wire", async () => {
  const { c, calls } = await provider("stop"), id = await create(c);
  c.prompt(id, "RUN\n" + find);
  const m = await next(calls);
  c.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: id } });
  await cancelled(c, m);
  assert.equal((await c.idle(id)).stopReason, "cancelled");
});

test("ordering: close revokes tools before cancel but delivers the final state", async () => {
  const sid = "slowCancel", { c, calls } = await provider(sid), id = await create(c);
  c.prompt(id, 'RUN\ntry { await tools.books__find({}) } catch {} try { await tools.books__find({}) } catch {} await tools.sandbox_create({id:"a"}); await tools.sandbox_exec({id:"a", command:"sleep 10"})');
  await next(calls);
  assert.ok((await c.ask("session/close", { sessionId: id })).result);
  assert.equal(c.updates(id).at(-1)?.stopReason, "cancelled");
  assert.equal(calls.length, 1);
  assert.equal((await stored(sid, id, "records")).length, 1);
});

test("ordering: an invalid message ends an open call without waiting for socket close", async () => {
  const { c, calls } = await provider("invalid"), id = await create(c);
  c.prompt(id, "RUN\n" + find);
  const m = await next(calls);
  c.send("{");
  assert.equal((await c.reply(null)).error.code, -32700);
  try {
    await until("failed read", async () => c.view(id).at(-1)?.text?.includes("unreachable"), 1200);
  } finally { respond(c, m, good); }
});

test("ordering: a failed delivery removes the offer and ends the call", async () => {
  const sid = "silent", { c, calls } = await provider(sid), id = await create(c);
  c.prompt(id, "RUN\n" + find);
  const m = await next(calls);
  await raw("connection/" + c.name + "/miss");
  try {
    await until("subscriber removed", async () => !(await stored(sid, id, "subscribers")).length, 4000);
    assert.equal(await stored(sid, id, "offeredClient"), "");
    await cancelled(c, m);
  } finally { respond(c, m, good); }
});

test("ordering: delete ends a read on another connection even if erase fails once", async () => {
  const sid = "retryErase", { c, calls } = await provider(sid), id = await create(c), other = await provider(sid);
  c.prompt(id, "RUN\n" + find);
  const m = await next(calls);
  await raw("hosted/" + sid + "/" + id + "/failAt", "erase");
  assert.ok((await other.c.ask("session/delete", { sessionId: id })).result);
  try {
    assert.equal(await stored(sid, id, "offeredClient"), "");
    await cancelled(c, m);
  } finally { await c.ask("session/delete", { sessionId: id }); }
});

test("ordering: the prompt immediately after cancel uses the new offer", async () => {
  const sid = "fresh", p = await provider(sid), { c, calls } = p, id = await create(c);
  c.prompt(id, 'RUN\nawait tools.sandbox_create({id:"a"}); await tools.sandbox_exec({id:"a", command:"sleep 10"})');
  await until("running command", async () => (await stored(sid, id, "calls")).length === 2);
  p.name = "search";
  await resume(c, id);
  c.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: id } });
  const later = c.prompt(id, "RUN\nreturn await tools.books__search({})");
  assert.ok((await c.reply(later)).result);
  await until("second script", async () => calls.length || c.updates(id).some(u => u.stopReason === "end_turn"), 5000);
  assert.equal(calls[0]?.params.params.name, "search");
  respond(c, calls[0]!, good);
  await until("new result", async () => c.view(id).at(-1)?.text?.includes("42"));
});

test("ordering: close interrupts discovery and late lists cannot reopen the session", async () => {
  const p = await provider("closing"), { c, lists } = p, id = await c.new();
  p.list = false;
  const opening = c.begin("session/resume", { ...place, sessionId: id });
  await next(lists, 1);
  const closing = c.begin("session/close", { sessionId: id });
  assert.ok((await c.reply(closing, 2000)).result);
  for (const m of lists) respond(c, m, { tools: [] });
  assert.ok((await c.reply(opening, 2000)).error);
  assert.equal((await c.reply(c.prompt(id, "closed"))).error.code, -32002);
});

test("ordering: a later empty resume wins over a slow discovery", async () => {
  const p = await provider("ordered"), { c, lists } = p, id = await c.new();
  p.list = false;
  const opening = c.begin("session/resume", { ...place, sessionId: id });
  await next(lists, 1);
  const later = c.begin("session/resume", { cwd: "/", sessionId: id });
  await sleep(300);
  for (const m of lists) respond(c, m, { tools: [] });
  assert.ok((await c.reply(opening)).result);
  assert.ok((await c.reply(later)).result);
  assert.ok(c.log.findIndex(m => m.id === opening) < c.log.findIndex(m => m.id === later));
});

test("ordering: a full connection refuses resume before discovery", async () => {
  const sid = "full", { c, lists } = await provider(sid), other = await provider(sid), id = await other.c.new();
  await Promise.all(Array.from({ length: 32 }, () => c.new()));
  assert.equal((await resume(c, id)).error.code, -32603);
  assert.equal(lists.length, 0);
});

test("ordering: access loss ends calls before the socket close callback", async () => {
  const sid = "revoked", { c, calls } = await provider(sid), id = await create(c);
  c.prompt(id, "RUN\n" + find);
  await next(calls);
  await raw("connection/" + c.name + "/revoke");
  c.begin("session/list");
  await until("revocation", async () => c.closed === 4401, 2000);
  await until("read stopped", async () => (await stored(sid, id, "records"))[0].outcome === "unreachable", 1500);
});

test("ordering: a stop during the access check prevents sending", async () => {
  const { c, calls } = await provider("early"), id = await create(c);
  await raw("connection/" + c.name + "/stopEarly");
  assert.match(await run(c, id, find), /unreachable/);
  assert.equal(calls.length, 0);
});

test("ordering: a message detects withdrawn tool access even without a tool answer", async () => {
  const sid = "withdrawn", { c, calls } = await provider(sid), id = await create(c);
  c.prompt(id, "RUN\n" + find);
  const m = await next(calls);
  await raw("connection/" + c.name + "/disable");
  await c.ask("session/list");
  try {
    await until("withdrawn", async () => (await stored(sid, id, "records"))[0].outcome === "unreachable", 1500);
  } finally { respond(c, m, good); }
});

test("ordering: closing a watcher stops this run but preserves the other provider", async () => {
  const sid = "slowCancel", owner = await provider(sid), watcher = await provider(sid), id = await watcher.c.new();
  await resume(owner.c, id);
  watcher.c.prompt(id, "RUN\ntry { await tools.books__find({}) } catch {} " + find);
  const m = await next(owner.calls);
  const closing = watcher.c.begin("session/close", { sessionId: id });
  await sleep(350);
  respond(owner.c, m, good);
  assert.ok((await watcher.c.reply(closing)).result);
  assert.equal(owner.calls.length, 1);
  const result = run(owner.c, id, find);
  respond(owner.c, await next(owner.calls, 1), good);
  assert.match(await result, /42/);
});

test("boundary: a failed withdrawal cannot prevent deletion or leak the error", async () => {
  const sid = "withdrawFailure", { c, calls } = await provider(sid), id = await create(c);
  c.prompt(id, "RUN\n" + find);
  const m = await next(calls);
  await raw("hosted/" + sid + "/" + id + "/failAt", "withdraw");
  const deleted = await c.ask("session/delete", { sessionId: id });
  assert.ok(deleted.result);
  await cancelled(c, m);
  assert.deepEqual((await c.ask("session/list")).result.sessions, []);
  assert.deepEqual((await stored(sid, id, "stored")).tables, []);
  assert.ok(!output().includes("PRIVATE_WITHDRAW_MARK"));
});

test("boundary: delete withdraws the existing provider after settings are removed", async () => {
  const sid = "removedSetting", { c, calls } = await provider(sid), id = await create(c), other = await provider(sid);
  c.prompt(id, "RUN\n" + find);
  const m = await next(calls);
  await raw("connection/" + other.c.name + "/disable");
  await raw("hosted/" + sid + "/" + id + "/failAt", "erase");
  try {
    assert.ok((await other.c.ask("session/delete", { sessionId: id })).result);
    assert.equal(await stored(sid, id, "offeredClient"), "");
    await cancelled(c, m);
  } finally { await c.ask("session/delete", { sessionId: id }); }
});

test("boundary: close stops local reads before the RPC finishes and failure releases the gate", async () => {
  const sid = "blockedClose", { c, calls } = await provider(sid), id = await create(c);
  const read = (key: string) => raw("connection/" + c.name + "/hostCall", key, id, "books", "books-id", "find", {});
  const pending = read("existing"), m = await next(calls);
  await raw("hosted/" + sid + "/" + id + "/failAt", "lateClose");
  const close = c.begin("session/close", { sessionId: id });
  await until("close entered", async () => stored(sid, id, "closing"), 2000);
  const during = read("during");
  try {
    await until("local cancellation", async () => c.log.some(r => r.method === "$/cancel_request" && r.params.requestId === m.id), 1000);
    assert.deepEqual(await pending, { code: "unreachable" });
    assert.deepEqual(await during, { code: "unreachable" });
    assert.equal(calls.length, 1);
  } finally {
    await stored(sid, id, "releaseClose");
    for (const call of calls) respond(c, call, good);
    await Promise.all([pending, during]);
  }
  assert.ok((await c.reply(close)).error);
  const again = run(c, id, find);
  respond(c, await next(calls, 1), good);
  assert.match(await again, /42/);
});

test("boundary: failure inside close leaves the current offer usable", async () => {
  const sid = "failedCancel", { c, calls } = await provider(sid), id = await create(c);
  await raw("hosted/" + sid + "/" + id + "/failAt", "cancel");
  assert.ok((await c.ask("session/close", { sessionId: id })).error);
  assert.equal(await stored(sid, id, "offeredClient"), decodeURIComponent(c.name));
  const result = run(c, id, find);
  respond(c, await next(calls), good);
  assert.match(await result, /42/);
});

test("boundary: a queued empty resume cannot take the offer from another client after close", async () => {
  const sid = "queuedEmpty", owner = await provider(sid), id = await create(owner.c), p = await provider(sid);
  p.list = false;
  const slow = p.c.begin("session/resume", { ...place, sessionId: id });
  await next(p.lists, 1);
  const empty = p.c.begin("session/resume", { cwd: "/", sessionId: id });
  assert.ok((await p.c.ask("session/close", { sessionId: id })).result);
  assert.equal((await p.c.reply(slow)).error.code, -32800);
  assert.equal((await p.c.reply(empty)).error?.code, -32800);
  assert.equal(await stored(sid, id, "offeredClient"), decodeURIComponent(owner.c.name));
});

test("boundary: close during the directory lookup cancels an empty resume", async () => {
  const owner = await Client.open(), id = await owner.new(), c = await Client.open();
  const held = raw("directory/x/holdLookup");
  await sleep(150);
  const empty = c.begin("session/resume", { cwd: "/", sessionId: id });
  await sleep(150);
  const closing = c.begin("session/close", { sessionId: id });
  await held;
  assert.equal((await c.reply(empty)).error?.code, -32800);
  assert.ok((await c.reply(closing)).result);
});

test("boundary: a failed read is not retried and the next read uses a working stub", async () => {
  const { c, calls } = await provider("failedStub"), id = await create(c);
  await raw("connection/" + c.name + "/failRead");
  assert.match(await run(c, id, find), /unreachable/);
  assert.equal(calls.length, 0);
  const result = run(c, id, find);
  respond(c, await next(calls), good);
  assert.match(await result, /42/);
});

for (const [scenario, sid] of [["markDeleting", "marked"], ["DELETE /host/session", "markAll"], ["failed lookup", "lookupError"]] as const) {
  test("liveness: no new read after " + scenario, async () => {
    const { c, calls } = await provider(sid), id = await create(c);
    // Hold the first read until the directory has changed. An old offer is still in storage.
    const result = run(c, id, "await tools.books__find({}); " + find);
    const first = await next(calls);
    if (scenario === "failed lookup") await raw("hostDirectory/" + sid + "/failLookup");
    else {
      await raw("hosted/" + sid + "/" + id + "/failAt", "erase");
      if (scenario === "markDeleting") await raw("hostDirectory/" + sid + "/delete", id);
      else assert.equal((await api("DELETE", "/host/session", undefined, await token(sid))).status, 200);
      assert.equal(await raw("hostDirectory/" + sid + "/get", id), null);
    }
    assert.equal(await stored(sid, id, "offeredClient"), decodeURIComponent(c.name));
    const request = c.request!;
    c.request = m => { const handled = request(m); if (handled) respond(c, m, good); return handled; };
    respond(c, first, good);
    const text = await result;
    assert.equal(calls.length, 1);
    assert.match(text, /unreachable/);
  });
}

for (const erased of [false, true]) test("liveness: discovery cannot reopen a " + (erased ? "fully erased" : "marked") + " session", async () => {
  const sid = erased ? "goneAfterBoot" : "pendingErase", owner = await provider(sid), id = await owner.c.new(), p = await provider(sid);
  p.list = false;
  const opening = p.c.begin("session/resume", { ...place, sessionId: id });
  await next(p.lists, 1);
  if (!erased) await raw("hosted/" + sid + "/" + id + "/failAt", "erase");
  assert.ok((await owner.c.ask("session/delete", { sessionId: id })).result);
  if (erased) {
    const boot = await stored(sid, id, "boot");
    await stored(sid, id, "restart");
    await until("new object", async () => (await stored(sid, id, "boot")) !== boot);
  }
  for (const m of p.lists) respond(p.c, m, { tools: [] });
  const reply = await p.c.reply(opening);
  if (erased) assert.deepEqual(await stored(sid, id, "stored"), { tables: [], alarm: null });
  assert.equal(reply.error?.code, -32002);
  assert.equal(await stored(sid, id, "hasOffer"), false);
  assert.ok(!(await stored(sid, id, "subscribers")).includes(decodeURIComponent(p.c.name)));
});

test("liveness: deletion during initial delivery rolls back the subscription", async () => {
  const sid = "duringAdd", owner = await provider(sid), id = await owner.c.new(), p = await provider(sid);
  const connection = "connection/" + p.c.name, client = decodeURIComponent(p.c.name);
  await raw(connection + "/holdDelivery");
  const opening = p.c.begin("session/resume", { ...place, sessionId: id });
  try {
    await until("subscriber added", async () => (await stored(sid, id, "subscribers")).includes(client), 3000);
    await raw("hosted/" + sid + "/" + id + "/failAt", "erase");
    await raw("hostDirectory/" + sid + "/delete", id);
  } finally { await raw(connection + "/releaseDelivery"); }
  assert.equal((await p.c.reply(opening)).error?.code, -32002);
  assert.ok(!(await stored(sid, id, "subscribers")).includes(client));
  assert.equal(await stored(sid, id, "hasOffer"), false);
});

test("liveness: progress keeps built-in details and omits host arguments", async () => {
  const { c, calls } = await provider("progress"), id = await create(c);
  const result = run(c, id, 'await tools.sandbox_create({id:"box"}); await tools.sandbox_exec({id:"box",command:"echo hi"}); return await tools.books__find({command:["private","argument"].join("-")})');
  const m = await next(calls);
  respond(c, m, good);
  await result;
  const steps = c.updates(id).flatMap(u => u.content?.[1]?.content?.text ?? []);
  assert.equal(m.params.params.arguments.command, "private-argument");
  const progress = steps.find(text => text.includes("books__find"));
  assert.ok(progress);
  assert.ok(progress.includes("- sandbox_exec `echo hi`"));
  assert.ok(!progress.includes("private-argument"));
});

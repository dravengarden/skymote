import assert from "node:assert/strict"; import { test } from "node:test";
import { claimsFor, newKey, signed, testKey } from "../tokens.ts"; import { Client, type Message } from "./client.ts"; import { answer, api, base, raw, sleep, start, until } from "./server.ts";

const key = await testKey(), token = (sid: string, over: object = {}) => signed(key, claimsFor({ aud: base, sub: "draven", sid, ...over }));
const host = async (method: string, sid: string, over: object = {}) => api(method, "/host/session", undefined, await token(sid, over));
const say = async (c: Client, id: string, text: string, idempotencyKey?: string) => { const from = c.log.length; const r = await c.reply(c.prompt(id, text, idempotencyKey)); assert.ok(r["result"], JSON.stringify(r)); return c.idle(id, from); };
const listed = async (c: Client) => (await c.ask("session/list"))["result"].sessions.map((s: Message) => s["sessionId"]);

test("a host's token opens /acp and /host/session, and nothing else", async () => {
  const good = await token("routes"); for (const [m, p] of [["GET", "/sessions"], ["POST", "/sessions"], ["GET", `/sessions/${crypto.randomUUID()}`], ["GET", "/status"], ["GET", "/machines"], ["DELETE", "/machines/hawk"], ["GET", "/host/session/x"], ["GET", "/host"]] as const) assert.equal((await api(m, p, m === "POST" ? { text: "x" } : undefined, good)).status, 403, p);
  assert.equal((await api("POST", "/enroll", undefined, good)).status, 401); assert.equal((await api("GET", "/host/session", undefined, good)).status, 405); assert.equal((await api("POST", "/host/session")).status, 404, "a machine is no host");
  const no = [await token("routes", { sub: "ann" }), await token("routes", { aud: "https://else.example" }), await signed(await newKey(), claimsFor({ aud: base, sub: "draven" })), await token("routes", { exp: Math.floor(Date.now() / 1000) - 1 }), await token("../x")];
  for (const t of no) for (const [m, p] of [["POST", "/host/session"], ["GET", "/acp"], ["GET", "/sessions"]] as const) assert.equal((await api(m, p, undefined, t)).status, 401);
});
test("a session of one sid does not exist for any other, nor for the owner, whatever is asked", async () => {
  const mine = await Client.open(true, await token("mine")), id = await mine.new(); await say(mine, id, "secret words"); const own = await start("of the owner"); await answer(own);
  assert.deepEqual(await listed(mine), [id]); assert.equal((await mine.ask("auth/status"))["result"].accounts[0].label, "draven");
  for (const [other, theirs] of [[await Client.open(true, await token("other")), id], [await Client.open(), id], [mine, own]] as const) {
    assert.ok(!(await listed(other)).includes(theirs)); const from = other.log.length;
    for (const [method, params] of [["session/resume", { cwd: "/" }], ["session/resume", { cwd: "/", replayFrom: { type: "start" } }], ["session/prompt", { prompt: [{ type: "text", text: "in" }] }], ["session/set_title", { title: "t" }], ["_skymote/pin", { pinned: true }]] as const) assert.equal((await other.ask(method, { sessionId: theirs, ...params }))["error"]?.code, -32002, method);
    await other.ask("session/close", { sessionId: theirs }); await other.ask("session/delete", { sessionId: theirs }); other.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: theirs } });
    assert.deepEqual(other.updates(theirs, from), []);
    for (const odd of [`../${theirs}`, `matrix~draven~mine/${id}`, `~${id}`]) assert.equal((await other.ask("session/resume", { sessionId: odd, cwd: "/" }))["error"]?.code, -32002, odd);
  }
  assert.deepEqual(await listed(mine), [id]); assert.equal((await api("GET", `/sessions/${own}`)).status, 200); assert.equal((await api("GET", `/sessions/${id}`)).status, 404);
  assert.equal(await say(mine, id, "still here").then((u) => u["stopReason"]), "end_turn");
});
test("a connection ends with its token, unless it gets a newer one for the same session", async () => {
  const short = (sid: string, seconds: number, rev = 1) => token(sid, { exp: Math.floor(Date.now() / 1000) + seconds, iat: Math.floor(Date.now() / 1000) - 1, rev });
  const ends = await Client.open(true, await short("ends", 4)), goes = await Client.open(true, await short("goes", 4)), id = await goes.new();
  for (const wrong of ["x", 5, undefined, await token("ends"), await signed(await newKey(), claimsFor({ aud: base, sub: "draven", sid: "goes" })), await short("goes", -1)]) assert.equal((await goes.ask("_skymote/authorize", { token: wrong }))["error"].code, -32602);
  assert.deepEqual((await goes.ask("_skymote/authorize", { token: await token("goes", { rev: 2, spend: 5 }) }))["result"]._meta["skymote/spending"], { rev: 2, spend: 5, used: 0, reserved: 0 });
  assert.equal((await goes.ask("_skymote/authorize", { token: await short("goes", 2, 1) }))["result"]._meta["skymote/spending"].rev, 2, "an older token took something back");
  await sleep(4500); assert.deepEqual(await listed(goes), []); assert.ok((await goes.ask("session/resume", { sessionId: id, cwd: "/" }))["result"]);
  ends.begin("session/list"); await until("closed", async () => ends.closed); assert.equal(ends.closed, 4401); const machine = await Client.open(); assert.equal((await machine.ask("_skymote/authorize", { token: await token("goes") }))["error"].code, -32601);
});
test("a listening client gets nothing after its token has ended", async () => {
  const s = Math.floor(Date.now() / 1000), c = await Client.open(true, await token("listens", { iat: s - 1, exp: s + 3 })), id = await c.new();
  await c.reply(c.prompt(id, `RUN\nawait tools.sandbox_create({ id: "a" }); for (let i = 0; i < 8; i++) await tools.sandbox_exec({ id: "a", command: "sleep 0.7" }); return "finished"`)); await sleep(Math.max(0, (s + 3) * 1000 - Date.now()) + 50); const from = c.log.length;
  await until("closed", async () => c.closed); assert.equal(c.closed, 4401); assert.equal(c.log.length, from);
  const again = await Client.open(true, await token("listens")); await until("the end", async () => { await again.ask("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "start" } }); return again.view(id).at(-1)?.["text"]?.includes("finished"); }); // the work went on
});
test("allowance: refused without money, told in figures, counted over sessions and deletions", async () => {
  const c = await Client.open(true, await token("money", { spend: 10_000 })), id = await c.new(), no = await c.reply(c.prompt(id, "hello")); assert.match(no["error"].message, /for this session/); assert.deepEqual(no["error"].data, { _meta: { "skymote/budget": { scope: "session" } } });
  await c.ask("_skymote/authorize", { token: await token("money", { rev: 2, spend: 60_000 }) }); await say(c, id, "hello");
  const told = c.updates(id).filter((u) => u["sessionUpdate"] === "usage_update").at(-1)!, now = await host("POST", "money", { rev: 1, spend: 9e6 }); assert.ok(now["used"] > 0); assert.equal(now["reserved"], 0); assert.deepEqual({ status: 200, ...told["_meta"]["skymote/spending"] }, now); assert.equal(now["spend"], 60_000); assert.deepEqual(told["cost"], { amount: now["used"] / 1e6, currency: "USD" });
  // Two sessions at once: each request alone would fit, both together do not.
  const other = await c.new(), results = await Promise.all([c.reply(c.prompt(id, "one")), c.reply(c.prompt(other, "two"))]); await sleep(1500); const texts = JSON.stringify(c.log); assert.ok(results.some((r) => r["error"]) || /for this session are used/.test(texts), "both were let through");
  const before = await host("POST", "money"); assert.ok(before["used"] + before["reserved"] <= 60_000); const gone = await host("DELETE", "money"); assert.equal(gone["used"], before["used"]); await until("deleted", async () => (await listed(c)).length === 0); assert.equal((await host("POST", "money"))["used"], before["used"]);
  await until("erased", async () => (await raw(`hosted/money/${id}`)).tables.length === 0);
});
test("when the deployment has no money the client can tell, also at the end of a run", async () => {
  const c = await Client.open(true, await token("broke", { spend: 9e8 })), id = await c.new(); await say(c, id, "x".repeat(8000));
  await raw("treasury/x/budget", [{ window: "24h", usd: 0 }]); try { assert.equal((await c.reply(c.prompt(id, "more")))["error"].data._meta["skymote/budget"].scope, "deployment"); } finally { await raw("treasury/x/budget", null); }
  const { used } = (await api("GET", "/status"))["budgets"][0]; await raw("treasury/x/budget", [{ window: "24h", usd: used + 0.0386 }]); // enough for the prompt alone
  try { const end = await say(c, id, "again"); assert.equal(end["stopReason"], "error"); assert.deepEqual(end["_meta"], { "skymote/budget": { scope: "deployment" } }); } finally { await raw("treasury/x/budget", null); }
});
test("a client that was away gets what came after an entry, whole calls included", async () => {
  const c = await Client.open(true, await token("away")), id = await c.new(); await say(c, id, "first"); await say(c, id, "RUN\nreturn 1 + 1"); await say(c, id, "last");
  const all = c.updates(id), entries = [...new Set(all.map((u) => u["_meta"]?.["skymote/entry"]).filter(Boolean))] as number[]; assert.ok(entries.length >= 7, String(entries));
  for (const after of [0, ...entries, entries.at(-1)! + 100]) {
    const d = await Client.open(true, await token("away")); assert.ok((await d.ask("session/resume", { sessionId: id, cwd: "/", replayFrom: { type: "_skymote/after", entry: after } }))["result"]);
    const got = d.updates(id), seen = new Set(got.map((u) => u["_meta"]?.["skymote/entry"])); for (const e of entries) if (e > after) assert.ok(seen.has(e), `after ${after}: ${e} is missing`);
    assert.equal(got.filter((u) => u["sessionUpdate"] === "replay_complete").length, 1); for (const item of d.view(id)) { const same = c.view(id).find((i) => i["id"] === item["id"]); assert.deepEqual([item["text"], item["status"]], [same?.["text"], same?.["status"]]); } await d.close();
  }
  for (const wrong of [{ type: "_skymote/after" }, { type: "_skymote/after", entry: "1" }, { type: "_skymote/after", entry: -1 }, { type: "_other" }]) assert.equal((await c.ask("session/resume", { sessionId: id, cwd: "/", replayFrom: wrong }))["error"].code, -32602);
});
test("without sandboxes neither the functions nor the prompt know them", async () => {
  const c = await Client.open(true, await token("noSandbox")), id = await c.new(), say = async (text: string) => { const from = c.log.length; await c.reply(c.prompt(id, text)); await c.idle(id, from); return String(c.view(id, from).at(-1)!["text"]); };
  const prompt = await say("PROMPT"); assert.match(prompt, /You have no commands and no files/); assert.doesNotMatch(prompt, /sandbox_|sandboxes/i); // Pi calls QuickJS a sandbox
  assert.match(await say(`RUN\nreturn await tools.sandbox_create({ id: "a" })`), /tools\.sandbox_create does not exist/); assert.match(await say("RUN\nreturn 6 * 7"), /42/);
  await c.ask("session/delete", { sessionId: id }); await c.close();
});
test("a silent script shows that it is alive", async () => {
  const c = await Client.open(true, await token("silent")), id = await c.new(); await c.reply(c.prompt(id, `RUN\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_exec({ id: "a", command: "sleep 5" }); return 1`)); await c.idle(id);
  const states = c.updates(id).filter((u) => u["sessionUpdate"] === "state_update").map((u) => u["state"]); assert.ok(states.filter((s) => s === "running").length >= 3, String(states)); assert.equal(states.at(-1), "idle");
});
test("a client that comes back is told how the work ended and the figures of now, also after a restart", async () => {
  const c = await Client.open(true, await token("back", { spend: 200_000 })), one = await c.new(), two = await c.new(); await say(c, one, "one"); await say(c, two, "two, which costs more"); await c.close();
  await raw(`hosted/back/${one}/restart`); await sleep(300); const now = await host("POST", "back", { rev: 2, spend: 300_000 });
  const d = await Client.open(true, await token("back", { spend: 200_000 })); await d.ask("session/resume", { sessionId: one, cwd: "/", replayFrom: { type: "start" } }); await until("figures", async () => d.updates(one).some((u) => u["sessionUpdate"] === "usage_update"));
  assert.deepEqual({ status: 200, ...d.updates(one).findLast((u) => u["sessionUpdate"] === "usage_update")!["_meta"]["skymote/spending"] }, now); assert.equal(now["rev"], 2);
  assert.equal(d.updates(one).findLast((u) => u["sessionUpdate"] === "state_update")!["stopReason"], "end_turn");
});

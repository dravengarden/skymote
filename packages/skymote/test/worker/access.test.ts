import assert from "node:assert/strict"; import { createHash } from "node:crypto"; import { test } from "node:test";
import { newToken } from "../../src/apply/enroll.ts"; import { ENROLL } from "../../src/machines.ts"; import { Client } from "./client.ts"; import { api, base, raw, sleep, start, until } from "./server.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const announced = (id: string, token: string, name: string, more = {}) => ({ [ENROLL + id]: JSON.stringify({ user: "draven", name, hash: sha(token), until: Date.now() + 60_000, ...more }) });
const claim = (token: string, secrets: object) => fetch(`${base}/test/enroll`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(secrets) }).then((r) => r.status);
const add = async (name: string) => { const { id, token } = newToken(); assert.equal(await claim(token, announced(id, token, name)), 200); return token; };
const status = async (token: string) => (await api("GET", "/status", undefined, token)).status;
const revoke = async (name: string) => assert.equal((await api("DELETE", `/machines/${name}`)).status, 200);

test("a machine gets in only if it was announced, in time, and with this very token", async () => {
  const { id, token } = newToken(), other = newToken(), secrets = announced(id, token, "one");
  assert.equal(await claim(token, {}), 401); assert.equal(await status(token), 401); assert.equal((await api("POST", "/enroll", undefined, token)).status, 401);
  assert.equal(await claim(`skm_${id}_${other.token.slice(-43)}`, secrets), 401); assert.equal(await claim(other.token, secrets), 401);
  for (const wrong of [{ until: Date.now() - 1 }, { until: "x" }, { user: "bob" }, { name: "a/b" }, { name: "" }, { hash: "" }]) assert.equal(await claim(token, announced(id, token, "one", wrong)), 401, JSON.stringify(wrong));
  assert.equal(await claim(token, secrets), 200); assert.equal(await claim(token, secrets), 200, "the answer may have been lost"); const me = await api("GET", "/status", undefined, token); assert.equal(me["machine"], "one"); assert.equal(me["release"], "r1"); assert.ok(me["budgets"].length);
  await revoke("one"); assert.equal(await status(token), 401); assert.equal(await claim(token, secrets), 401, "a revoked one came back");
  const [a, b] = await Promise.all([add("two"), add("three")]); assert.equal(await status(a), 200); assert.equal(await status(b), 200);
});
test("machines: listed without anything secret, replaced by name, and ended by time", async () => {
  const token = await add("list"), all = await api("GET", "/machines", undefined, token), mine = all["machines"].find((m: any) => m.name === "list"); assert.deepEqual(Object.keys(mine).sort(), ["createdAt", "current", "expiresAt", "name", "usedAt"]); assert.equal(mine.current, true); assert.ok(all["ownerToken"].usedAt > 0);
  const next = await add("list"); assert.equal(await status(token), 401); assert.equal(await status(next), 200);
  assert.equal((await api("DELETE", "/machines/nobody")).status, 404); assert.equal((await api("POST", "/machines", {}, next)).status, 405);
  await raw("access/x/age", "list", 91 * 86_400_000); assert.equal(await status(next), 401);
});
test("a revoked machine: its next message is not handled, awake or asleep", async () => {
  for (const [name, wait] of [["awake", 0], ["asleep", 14_000]] as const) {
    const token = await add(name), c = await Client.open(true, token), id = await c.new(); await c.reply(c.prompt(id, "hello")); await c.idle(id);
    const boot = await raw(`connection/${c.name}/boot`); await sleep(wait); await revoke(name); const from = c.log.length;
    c.prompt(id, "after"); await until("closed", async () => c.closed); assert.equal(c.closed, 4401); assert.equal(c.log.length, from);
    if (wait) assert.notEqual(await raw(`connection/${c.name}/boot`), boot, "it was not asleep");
    await sleep(500); assert.ok(!(await api("GET", `/sessions/${id}`))["entries"].some((e: any) => e.text === "after"));
  }
});
test("a revoked machine that only listens gets nothing more, others do, and the work goes on", async () => {
  const token = await add("listener"), c = await Client.open(true, token), id = await c.new(), other = await Client.open(); await other.ask("session/resume", { sessionId: id, cwd: "/" });
  await c.reply(c.prompt(id, `RUN\nawait tools.sandbox_create({ id: "a" }); for (let i = 0; i < 8; i++) await tools.sandbox_exec({ id: "a", command: "sleep 0.7" }); return "finished"`)); await revoke("listener"); await sleep(1600); const from = c.log.length;
  assert.equal((await other.idle(id))["stopReason"], "end_turn"); assert.equal(c.closed, 4401); assert.ok(c.log.length - from <= 0, "something was sent after the check"); assert.match(other.view(id).at(-1)!["text"], /finished/);
});
test("a revoked machine gets no late refusal and no answer to nonsense", async () => {
  for (const name of ["late", "nonsense"]) {
    const token = await add(name), c = await Client.open(true, token), id = await c.new(); await raw(`session/${id}/failAt`, "late");
    if (name === "late") { c.prompt(id, "x"); await sleep(300); await revoke(name); } else { await revoke(name); c.send("no json"); }
    const from = c.log.length; await until("closed", async () => c.closed, 8000); assert.equal(c.closed, 4401); assert.deepEqual(c.log.slice(from), []);
  }
});
test("if nobody can say who has access, nobody gets in and nothing is sent", async () => {
  const token = await add("doubt"), c = await Client.open(true, token), id = await c.new();
  await raw("access/x/fail", true);
  try { assert.equal((await api("GET", "/sessions", undefined, token)).status, 503); c.prompt(id, "in doubt"); await until("closed", async () => c.closed); assert.equal(c.closed, 1013); assert.equal(await status("test-token"), 200, "the old token needs nobody"); } finally { await raw("access/x/fail", false); }
  assert.equal(await status(token), 200); assert.ok(!(await api("GET", `/sessions/${id}`))["entries"]?.length);
});
test("messages keep their order while access is checked", async () => {
  const token = await add("order"), c = await Client.open(true, token), id = await c.new(); const asked = Array.from({ length: 12 }, (_, i) => c.prompt(id, `n${i}`)); await Promise.all(asked.map((a) => c.reply(a)));
  await until("all", async () => { const s = await api("GET", `/sessions/${id}`); return s["busy"] === false && s["entries"].filter((e: any) => e.role === "user").length === 12; });
  assert.deepEqual((await api("GET", `/sessions/${id}`))["entries"].filter((e: any) => e.role === "user").map((e: any) => e.text), Array.from({ length: 12 }, (_, i) => `n${i}`)); await start("x");
});

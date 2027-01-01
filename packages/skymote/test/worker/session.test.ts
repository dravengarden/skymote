import assert from "node:assert/strict"; import { test } from "node:test";
import { Client } from "./client.ts"; import { answer, api, output, raw, sleep, start, until } from "./server.ts";

const run = async (code: string) => answer(await start(`RUN\n${code}`));

test("only the owner gets in, and unknown sessions do not exist", async () => {
  assert.equal((await api("GET", "/sessions", undefined, "wrong")).status, 401); const id = crypto.randomUUID();
  for (const [m, p] of [["GET", ""], ["POST", ""], ["DELETE", ""], ["POST", "/abort"]] as const) assert.equal((await api(m, `/sessions/${id}${p}`, m === "POST" ? { text: "x" } : undefined)).status, 404);
  assert.deepEqual((await raw(`session/${id}/stored`)).tables, []);
});
test("the model is offered only codemode", async () => { assert.equal(await answer(await start("TOOLS")), '["codemode"]'); });
test("the instructions of the deployment are in the prompt", async () => { assert.match(await answer(await start("PROMPT")), /Call the owner captain\./); });
test("a script uses a skill and a sandbox", async () => {
  await raw("skill/greet", { "SKILL.md": "---\nname: greet\ndescription: How to greet.\n---\nSay AHOY.", "scripts/a.sh": "echo from the skill\n", "references/deep/b.md": "b" });

  const text = await run(`const s = await tools.activate_skill({ name: "greet" }); await tools.sandbox_create({ id: "a" }); await tools.sandbox_write({ id: "a", path: "x/y", content: "one\\n" });
    const r = await tools.sandbox_exec({ id: "a", command: "cat x/y && exit 3" }); const i = await tools.sandbox_install_skill({ id: "a", name: "greet" }), f = await tools.sandbox_read({ id: "a", path: i.path + "/scripts/a.sh" }), no = await tools.sandbox_install_skill({ id: "a", name: "../x" }).catch((e) => e.message);
    return { ahoy: s.includes("AHOY"), i, f, no, r, l: await tools.sandbox_list({}) , api: await api("sandbox") }`);
  assert.match(text, /"ahoy":true/); assert.match(text, /"exitCode":3,"stdout":"one\\n"/); assert.match(text, /"free":2/); assert.match(text, /"path":".skills\/greet","files":\["references\/deep\/b.md","scripts\/a.sh"\]/); assert.match(text, /"content":"echo from the skill\\n"/); assert.match(text, /There is no skill/); assert.match(text, /sandbox_exec\(/);
});
test("hostile scripts end alone and the session still answers", async () => {
  const id = await start("RUN\nwhile (true) {}"); let slow = 0, end = false; const watch = (async () => { while (!end) { const t = Date.now(); await api("GET", `/sessions/${id}`); slow = Math.max(slow, Date.now() - t); await sleep(50); } })();
  assert.match(await answer(id), /interrupt budget/); end = true; await watch; assert.ok(slow < 3000, `slowest answer ${slow} ms`);
  assert.match(await run("const a = []; while (true) a.push('x'.repeat(1e6) + a.length)"), /out of memory/);
  assert.ok((await run('// @options: {"max_output_tokens": 900000}\nreturn "ab ".repeat(300000)')).length < 45_000);
  assert.match(await run('// @options: {"timeout_ms": 500}\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_exec({ id: "a", command: "sleep 60" })'), /timed out/);
  await assert.doesNotReject(run("store('k', 1)")); assert.match(await run("store('k', 'x'.repeat(300000)); return 'stored'"), /Script failed/);
});
test("quotas: 100 calls, pool size, command time, tool rounds", async () => {
  assert.match(await run(`await tools.sandbox_create({ id: "a" }); let n = 1; try { while (n < 200) { await tools.sandbox_exec({ id: "a", command: "echo" }); n++ } } catch (e) { return n + e.message }`), /100This script used all 100/);
  assert.match(await run(`for (const id of ["a","b","c","d"]) await tools.sandbox_create({ id })`), /Pool \\?"memory\\?" is full/);
  assert.match(await run(`await tools.sandbox_create({ id: "a" }); await tools.sandbox_exec({ id: "a", command: "echo", timeout_ms: 700000 })`), /timeout_ms must be/);
  const loop = await start("LOOP"); await until("turn limit", async () => { const s = await api("GET", `/sessions/${loop}`); return s["busy"] === false && s["entries"].filter((e: any) => e.code).length === 5; }, 10_000).catch(async (e) => { console.log(JSON.stringify(await api("GET", `/sessions/${loop}`)).slice(0, 1500)); throw e; });
});
test("a restart keeps the script, its quota and its running command", async () => {
  const id = await start(`RUN\nawait tools.sandbox_create({ id: "a" }); for (let i = 0; i < 97; i++) await tools.sandbox_exec({ id: "a", command: "echo" });
    const r = await tools.sandbox_exec({ id: "a", command: "sleep 4 && echo slept" }); await tools.sandbox_exec({ id: "a", command: "echo" }); try { await tools.sandbox_exec({ id: "a", command: "echo" }); return "allowed" } catch (e) { return r.stdout + e.message }`);
  await until("call 99", async () => (await raw(`session/${id}/calls`)).length === 99); await sleep(500); const before = (await raw(`session/${id}/started`)).length;
  await raw(`session/${id}/restart`); assert.match(await answer(id), /slept\n?\\?n?This script used all 100/);
  const after = await raw(`session/${id}/started`); assert.equal(after.length, before + 1); assert.equal(new Set(after).size, after.length);
});
test("the end of a run and its reason are told; abort ends one", async () => {
  const id = await start("hello"); await answer(id); assert.deepEqual((await api("GET", `/sessions/${id}`))["end"], { reason: "end_turn" });
  await api("POST", `/sessions/${id}`, { text: `RUN\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_exec({ id: "a", command: "sleep 100" })` }); await until("command", async () => (await raw(`session/${id}/calls`)).length === 2);
  const during = await api("GET", `/sessions/${id}`); assert.equal(during["busy"], true); assert.equal(during["end"], undefined, "this is the end of the run before");
  await api("POST", `/sessions/${id}/abort`); const after = await until("idle", async () => { const s = await api("GET", `/sessions/${id}`); return s["busy"] === false && s; }); assert.equal(after["end"].reason, "cancelled"); assert.ok((await raw(`session/${id}/calls`)).every((c: any) => c.ended_at !== null));
  await raw(`session/${id}/restart`); await sleep(300); assert.equal((await api("GET", `/sessions/${id}`))["end"].reason, "cancelled");
  await api("POST", `/sessions/${id}`, { text: "FAIL" }); const failed = await until("failure", async () => { const s = await api("GET", `/sessions/${id}`); return s["busy"] === false && s; }); assert.equal(failed["end"].reason, "error"); assert.match(failed["end"].message, /the model is gone/);
});
test("an idle session leaves memory; a forgotten timer would prevent it", async () => {
  const open = async () => { const id = await start(`RUN\nawait tools.sandbox_create({ id: "a" }); return (await tools.sandbox_exec({ id: "a", command: "echo hi" })).stdout`); await answer(id); return { id, boot: await raw(`session/${id}/boot`) }; };
  const idle = await open(), held = await open(); await raw(`session/${held.id}/holdTimer`); await sleep(25_000);
  assert.notEqual(await raw(`session/${idle.id}/boot`), idle.boot, "it stayed in memory"); assert.equal(await raw(`session/${held.id}/boot`), held.boot, "this test proves nothing");
});
test("a long conversation is shortened for the model, and goes on", async () => {
  const id = await start(`RUN\nstore("k", "kept"); return "FIRST"`), say = async (text: string) => { const n = (await api("GET", `/sessions/${id}`))["entries"].length; await api("POST", `/sessions/${id}`, { text }); await until("reply", async () => { const s = await api("GET", `/sessions/${id}`); return s["busy"] === false && (s["entries"].length > n || n === 50); }); return answer(id); };
  await answer(id); assert.equal(JSON.parse(await say("CONTEXT 1")).first, true);
  for (let i = 0; i < 6; i++) await say(`${i} ${"long text ".repeat(15_000)}`);
  const now = JSON.parse(await say("CONTEXT 2")); console.log(now); assert.equal(now.short, true); assert.equal(now.first, false); assert.ok(now.chars < 700_000); assert.deepEqual([...new Set(now.tools)], ["codemode"]);
  assert.match(await say(`RUN\nreturn load("k")`), /\nkept$/); await raw(`session/${id}/restart`); await sleep(300); assert.match(await say(`RUN\nreturn load("k") + "!"`), /\nkept!$/);
});
test("active time is counted and ends a run", async () => {
  const s = (await api("GET", "/sessions"))["sessions"]; assert.ok(s.length > 5); assert.ok(s.filter((x: any) => x.activeMs > 0 && x.bytes > 0).length >= s.length - 1, JSON.stringify(s));
  await raw("directory/x/limit", { sessionActiveMs: 2500 }); await sleep(200);
  const id = await start(`RUN\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_exec({ id: "a", command: "sleep 100" })`), t = Date.now();
  await until("start", async () => (await raw(`session/${id}/calls`)).length === 2); await until("end", async () => (await api("GET", `/sessions/${id}`))["busy"] === false, 15_000); assert.ok(Date.now() - t < 6000);
  await until("refusal", async () => (await api("POST", `/sessions/${id}`, { text: "more" })).status === 409, 5000); await raw("directory/x/limit", {}); await sleep(200);
});
test("the budget is shared by all sessions, counts what was used, and stops a run", async () => {
  const used = async () => (await api("GET", "/status"))["budgets"][0].used as number, id = await start("hello"); await answer(id);
  const before = await used(); assert.ok(before > 0); await api("POST", `/sessions/${id}`, { text: "x".repeat(8000) }); await until("counted", async () => (await used()) > before && (await api("GET", `/sessions/${id}`))["busy"] === false);
  assert.ok((await used()) - before < 0.02, "the reservation of the longest answer was not settled");
  // Room for the prompt check, but not for a request with everything the session already contains.
  const now = await used(); await raw("treasury/x/budget", [{ window: "24h", usd: now + 0.0386 }]); assert.equal((await api("POST", `/sessions/${id}`, { text: "again" })).status, 202);
  const end = await until("failure", async () => { const s = await api("GET", `/sessions/${id}`); return s["busy"] === false && s["entries"].at(-1).error && s["entries"]; });
  assert.match(end.at(-1).text, /^Out of budget: .* for 24h .*UTC\.$/); assert.equal(end.filter((e: any) => e.error).length, 1, "it was retried"); assert.ok((await used()) - now < 1e-9);
  await raw("treasury/x/budget", [{ window: "24h", usd: now }]); const no = await api("POST", "/sessions", { text: "other session" }); assert.equal(no.status, 409); assert.match(no["error"], /Out of budget/); assert.ok(!(await api("GET", "/sessions"))["sessions"].some((s: any) => s.title === "other session"));
  await raw("treasury/x/budget", "nonsense"); assert.equal((await api("POST", `/sessions/${id}`, { text: "more" })).status, 500, "wrong settings must not remove the limit");
  await raw("treasury/x/budget", null); await api("POST", `/sessions/${id}`, { text: "and on" }); await until("answer", async () => (await api("GET", `/sessions/${id}`))["entries"].at(-1).text === "and on" && (await api("GET", `/sessions/${id}`))["busy"] === false);
});
for (const point of ["none", "marked", "sandboxes", "erased"]) test(`deletion leaves nothing behind, crash: ${point}`, async () => {
  const id = await start(`RUN\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_create({ id: "b" }); await tools.sandbox_exec({ id: "a", command: "sleep 100" })`);
  await until("command", async () => (await raw(`session/${id}/calls`)).length === 3); assert.ok((await raw(`session/${id}/stored`)).tables.length > 5);
  if (point !== "none") await raw("directory/x/crashAt", point, id);
  await api("DELETE", `/sessions/${id}`).catch(() => {}); assert.equal((await api("GET", `/sessions/${id}`)).status, 404); assert.ok(!(await api("GET", "/sessions"))["sessions"].some((x: any) => x.id === id));
  const end = await until("clean", async () => { const r = await raw("directory/x/retryNow"); return r.rows?.every((x: any) => x.id !== id) && r; }, 20_000); assert.ok(end.rows.every((x: any) => x.state === "active"));
  await sleep(1500); assert.deepEqual(await raw(`session/${id}/stored`), { tables: [], alarm: null });
});
test("a part follows the runs, and one that cannot be deleted yet keeps the data until the deletion is repeated", async () => {
  const id = await start(`RUN\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_exec({ id: "a", command: "sleep 2" })`); await until("run", async () => (await raw(`session/${id}/part`)) === "ran"); await answer(id);
  await until("idle", async () => (await raw(`session/${id}/part`)) === "idle"); await raw(`session/${id}/failAt`, "part");
  await api("DELETE", `/sessions/${id}`); assert.equal((await api("GET", `/sessions/${id}`)).status, 404, "it is gone for the user");
  assert.equal(await raw(`session/${id}/part`), "idle"); assert.equal((await raw(`session/${id}/calls`)).length, 2);
  const end = await raw("directory/x/retryNow"); assert.ok(end.rows.every((x: any) => x.id !== id)); assert.deepEqual(await raw(`session/${id}/stored`), { tables: [], alarm: null });
});
test("own functions: looked up, called with an id, and JSON comes back", async () => {
  const id = await start(`RUN\nconst types = await api("shop"); const a = await tools.shop__count({ key: "plain" }); return { types: JSON.stringify(types), a, nothing: await tools.shop__nothing({}), slow: await tools.shop__slow({}).catch((e) => e.message), wrong: await tools.shop__count({}).catch((e) => e.message) }`), said = await answer(id);
  assert.match(said, /shop__count/); assert.match(said, /op-[0-9a-hjkmnp-tv-z]{10}/); assert.match(said, /1970-01-01T00:00:00.000Z/); assert.match(said, /"?nothing"?: ?null/); assert.match(said, /shop__slow did not answer within/); assert.match(said, /key/);
});
test("a conversation goes on with the model of a new release", async () => {
  const id = await start("MODEL"); assert.equal(await answer(id), "scripted"); await raw(`session/${id}/nextModel`, "newer"); await raw(`session/${id}/restart`); await sleep(300);
  await api("POST", `/sessions/${id}`, { text: "MODEL" }); await until("the new model", async () => (await answer(id)) === "newer");
});
for (const [fn, release, runs] of [["count", "r1", 2], ["count", "r2", 1], ["refund", "r1", 1]] as const) test(`own functions: ${fn} is interrupted, and goes on in release ${release}`, async () => {
  const key = `${fn}-${release}`, id = await start(`RUN\nlet r; try { r = await tools.shop__${fn}({ key: "${key}", ms: 3000 }) } catch (e) { r = "CAUGHT " + e.message }; return { r, after: (await tools.shop__count({ key: "${key}-after" })).times }`);
  const first = (await until("begun", async () => { const ids = await raw(`session/${id}/shopCalls`, key); return ids.length && ids; }))[0];
  await raw(`session/${id}/release`, release); await raw(`session/${id}/restart`);
  const said = await answer(id), ids = await raw(`session/${id}/shopCalls`, key); assert.deepEqual(ids, Array(runs).fill(first), said); assert.match(said, /"?after"?: ?1/);
  if (runs === 1) assert.match(said, new RegExp(`CAUGHT .*shop__${fn} was interrupted.* ${first}`)); else assert.doesNotMatch(said, /CAUGHT/);
});
test("an alarm that arrives after the deletion stores nothing", async () => {
  const id = await start("hi"); await answer(id); await api("DELETE", `/sessions/${id}`); await raw(`session/${id}/lateAlarm`);
  assert.deepEqual(await raw(`session/${id}/stored`), { tables: [], alarm: null });
});
test("an unused session deletes itself", async () => {
  const id = await start("hi"); await answer(id); assert.ok((await raw("directory/x/age", id, 19 * 86_400_000)).at > Date.now()); assert.equal(await raw("directory/x/age", id, 2 * 86_400_000), "gone");
  await until("erased", async () => (await raw(`session/${id}/stored`)).tables.length === 0); assert.equal((await api("GET", `/sessions/${id}`)).status, 404);
});
test("after the time was made shorter, the next prompt brings the expiry forward", async () => {
  const id = await start("hi"); await answer(id); const usual = await raw(`session/${id}/expiresIn`); assert.ok(usual > 19.9 && usual <= 20, String(usual));
  await raw(`session/${id}/expiryIn`, 90); await api("POST", `/sessions/${id}`, { text: "again" }); await until("moved", async () => (await raw(`session/${id}/expiresIn`)) <= 20);
  await raw(`session/${id}/expiryIn`, 1); await api("POST", `/sessions/${id}`, { text: "more" }); await until("answer", async () => (await answer(id)) === "more"); assert.ok(await raw(`session/${id}/expiresIn`) <= 1, "an early one stays; the directory moves it");
});
test("nothing of a conversation is in the log, also if something fails", async () => {
  const mark = `PRIVATE_${crypto.randomUUID()}`, id = await start(`RUN\n// ${mark}\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_write({ id: "a", path: "f", content: "${mark}" }); const r = await tools.sandbox_exec({ id: "a", command: "cat f" }); console.log(r.stdout); await tools.sandbox_exec({ id: "${mark}", command: "x" }).catch(() => {}); throw new Error(r.stdout)`);
  assert.match(await answer(id), new RegExp(mark)); // it is an answer to the user
  const c = await Client.open(), acp = await c.new(); await raw(`session/${acp}/failAt`, "directory"); // an error with the text of the prompt, across two objects
  await c.reply(c.prompt(acp, mark)); await c.idle(acp); assert.equal(c.view(acp).at(-1)!["text"], mark);
  assert.equal((await api("GET", `/sessions?after=${mark}`)).status, 500); await c.ask(mark); c.send(`{${mark}`); await c.close(); await sleep(500);
  assert.match(output(), /prompt.*Error/); assert.ok(!output().includes(mark), output().split("\n").filter((l) => l.includes(mark)).join("\n").slice(0, 1500));
});
test("what the owner's directory had counted is taken over, once, and nothing is forgotten in a restart", async () => {
  const used = async () => Math.round((await api("GET", "/status"))["budgets"][0].used * 1e6) as number, before = await used();
  await raw("directory/draven/spend", 123_456); await raw("treasury/x/restart"); await sleep(200); assert.equal(await used(), before, "taken over twice");
  await raw("treasury/x/restart", false); await sleep(200); assert.equal(await used(), before + 123_456); await raw("treasury/x/restart"); await sleep(200); assert.equal(await used(), before + 123_456);
});

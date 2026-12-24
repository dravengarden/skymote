import assert from "node:assert/strict"; import { spawn, type ChildProcess } from "node:child_process"; import { mkdtempSync, rmSync } from "node:fs"; import net from "node:net"; import { tmpdir } from "node:os"; import path from "node:path"; import { after, before, test } from "node:test";

const root = path.resolve(import.meta.dirname, "../../../.."), state = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "skymote-test-"));
let dev: ChildProcess, base = "", log = "";
const free = () => new Promise<number>((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as net.AddressInfo; s.close(() => r(port)); }); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const api = async (method: string, at: string, body?: unknown, token = "test-token") => { const r = await fetch(base + at, { method, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, ...(await r.json() as Record<string, any>) } as Record<string, any>; };
const raw = async (at: string, ...args: unknown[]) => (await fetch(`${base}/test/${at}`, { method: "POST", body: JSON.stringify(args) })).json() as Promise<any>;
const until = async <T>(what: string, f: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> => { for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const v = await f().catch(() => undefined); if (v) return v as T; } throw new Error(`timeout: ${what}\n${log.replace(/^.*(GET|POST) .*$/gm, "").replace(/\n+/g, "\n").slice(-2500)}`); };
const start = async (text: string) => { const r = await api("POST", "/sessions", { text }); assert.equal(r.status, 202, JSON.stringify(r)); return r["id"] as string; };
const answer = (id: string, ms?: number) => until("answer", async () => { const s = await api("GET", `/sessions/${id}`); const last = s["entries"]?.at(-1); return s["busy"] === false && last?.role === "assistant" && !last.code ? last.text as string : undefined; }, ms);
const run = async (code: string) => answer(await start(`RUN\n${code}`));

before(async () => {
  const port = await free();
  dev = spawn("npx", ["wrangler", "dev", "-c", path.join(import.meta.dirname, "wrangler.jsonc"), "-c", path.join(root, "packages/script-worker/wrangler.jsonc"), "--port", String(port), "--inspector-port", String(await free()), "--persist-to", state, "--local"], { cwd: root, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }, detached: true });
  for (const s of [dev.stdout!, dev.stderr!]) s.on("data", (d) => { log += d; });
  base = `http://127.0.0.1:${port}`; await until("server", async () => (await fetch(base)).status === 401, 90_000);
});
after(() => { try { process.kill(-dev.pid!, "SIGTERM"); } catch { /* ended */ } rmSync(state, { recursive: true, force: true }); if (process.env["SHOW_LOG"]) console.log(log); });

test("only the owner gets in, and unknown sessions do not exist", async () => {
  assert.equal((await api("GET", "/sessions", undefined, "wrong")).status, 401); const id = crypto.randomUUID();
  for (const [m, p] of [["GET", ""], ["POST", ""], ["DELETE", ""], ["POST", "/abort"], ["GET", "/events"]] as const) assert.equal((await api(m, `/sessions/${id}${p}`, m === "POST" ? { text: "x" } : undefined)).status, 404);
  assert.deepEqual((await raw(`session/${id}/stored`)).tables, []);
});
test("the model is offered only codemode", async () => { assert.equal(await answer(await start("TOOLS")), '["codemode"]'); });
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
test("events: entries, then idle; abort ends a run", async () => {
  const id = await start("hello"); await answer(id); const events: any[] = [];
  const ws = new WebSocket(`${base.replace("http", "ws")}/sessions/${id}/events`, { headers: { authorization: "Bearer test-token" } } as never); ws.onmessage = (e) => events.push(JSON.parse(String(e.data))); await new Promise((r) => { ws.onopen = r; });
  await api("POST", `/sessions/${id}`, { text: "again" }); await until("idle", async () => events.at(-1)?.type === "idle");
  assert.deepEqual(events.filter((e) => e.type === "entry").map((e) => [e.entry.role, e.entry.text]), [["user", "again"], ["assistant", "again"]]);
  await api("POST", `/sessions/${id}`, { text: `RUN\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_exec({ id: "a", command: "sleep 100" })` }); await until("command", async () => (await raw(`session/${id}/calls`)).length === 2);
  const n = events.length; await api("POST", `/sessions/${id}/abort`); await until("idle", async () => events.slice(n).some((e) => e.type === "idle")); assert.ok((await raw(`session/${id}/calls`)).every((c: any) => c.ended_at !== null)); ws.close();
});
test("an idle session leaves memory while its client stays connected; a forgotten timer would prevent it", async () => {
  const open = async () => {
    const id = await start(`RUN\nawait tools.sandbox_create({ id: "a" }); return (await tools.sandbox_exec({ id: "a", command: "echo hi" })).stdout`); await answer(id); const events: any[] = [];
    const ws = new WebSocket(`${base.replace("http", "ws")}/sessions/${id}/events`, { headers: { authorization: "Bearer test-token" } } as never); ws.onmessage = (e) => events.push(String(e.data)); await new Promise((r) => { ws.onopen = r; });
    return { id, ws, events, boot: await raw(`session/${id}/boot`) };
  };
  const idle = await open(), held = await open(); await raw(`session/${held.id}/holdTimer`); await sleep(25_000);
  assert.notEqual(await raw(`session/${idle.id}/boot`), idle.boot, "it stayed in memory"); assert.equal(await raw(`session/${held.id}/boot`), held.boot, "this test proves nothing");
  assert.equal(idle.ws.readyState, 1); await api("POST", `/sessions/${idle.id}`, { text: "awake" }); await until("events after sleep", async () => idle.events.at(-1)?.includes('"idle"') && idle.events.some((e) => e.includes("awake"))); idle.ws.close(); held.ws.close();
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
  const used = async () => (await api("GET", "/usage"))["budgets"][0].used as number, id = await start("hello"); await answer(id);
  const before = await used(); assert.ok(before > 0); await api("POST", `/sessions/${id}`, { text: "x".repeat(8000) }); await until("counted", async () => (await used()) > before && (await api("GET", `/sessions/${id}`))["busy"] === false);
  assert.ok((await used()) - before < 0.02, "the reservation of the longest answer was not settled");
  // Room for the prompt check, but not for a request with everything the session already contains.
  const now = await used(); await raw("directory/x/budget", [{ window: "24h", usd: now + 0.0386 }]); assert.equal((await api("POST", `/sessions/${id}`, { text: "again" })).status, 202);
  const end = await until("failure", async () => { const s = await api("GET", `/sessions/${id}`); return s["busy"] === false && s["entries"].at(-1).error && s["entries"]; });
  assert.match(end.at(-1).text, /^Out of budget: .* for 24h .*UTC\.$/); assert.equal(end.filter((e: any) => e.error).length, 1, "it was retried"); assert.ok((await used()) - now < 1e-9);
  await raw("directory/x/budget", [{ window: "24h", usd: now }]); const no = await api("POST", "/sessions", { text: "other session" }); assert.equal(no.status, 409); assert.match(no["error"], /Out of budget/); assert.ok(!(await api("GET", "/sessions"))["sessions"].some((s: any) => s.title === "other session"));
  await raw("directory/x/budget", "nonsense"); assert.equal((await api("POST", `/sessions/${id}`, { text: "more" })).status, 500, "wrong settings must not remove the limit");
  await raw("directory/x/budget", null); await api("POST", `/sessions/${id}`, { text: "and on" }); await until("answer", async () => (await api("GET", `/sessions/${id}`))["entries"].at(-1).text === "and on" && (await api("GET", `/sessions/${id}`))["busy"] === false);
});
for (const point of ["none", "marked", "sandboxes", "erased"]) test(`deletion leaves nothing behind, crash: ${point}`, async () => {
  const id = await start(`RUN\nawait tools.sandbox_create({ id: "a" }); await tools.sandbox_create({ id: "b" }); await tools.sandbox_exec({ id: "a", command: "sleep 100" })`);
  await until("command", async () => (await raw(`session/${id}/calls`)).length === 3); assert.ok((await raw(`session/${id}/stored`)).tables.length > 5);
  if (point !== "none") await raw("directory/x/crashAt", point, id);
  await api("DELETE", `/sessions/${id}`).catch(() => {}); assert.equal((await api("GET", `/sessions/${id}`)).status, 404); assert.ok(!(await api("GET", "/sessions"))["sessions"].some((x: any) => x.id === id));
  const end = await until("clean", async () => { const r = await raw("directory/x/retryNow"); return r.rows?.every((x: any) => x.id !== id) && r; }, 20_000); assert.ok(end.rows.every((x: any) => x.state === "active"));
  await sleep(1500); assert.deepEqual(await raw(`session/${id}/stored`), { tables: [], alarm: null });
});
test("an unused session deletes itself", async () => {
  const id = await start("hi"); await answer(id); assert.ok((await raw("directory/x/age", id, 29 * 86_400_000)).at > Date.now()); assert.equal(await raw("directory/x/age", id, 2 * 86_400_000), "gone");
  await until("erased", async () => (await raw(`session/${id}/stored`)).tables.length === 0); assert.equal((await api("GET", `/sessions/${id}`)).status, 404);
});

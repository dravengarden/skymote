import assert from "node:assert/strict"; import { spawn } from "node:child_process"; import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"; import { createServer } from "node:http"; import type { AddressInfo } from "node:net"; import { tmpdir } from "node:os"; import path from "node:path"; import { after, test } from "node:test";
import { addMachine, newToken } from "../src/apply/enroll.ts"; import { ENROLL } from "../src/machines.ts";

/** A server with one session. `replies` are the pages it gives, one after the other; the last one stays. */
const ID = "11111111-2222-4333-8444-555555555555", TOKEN = newToken().token, seen: string[] = []; let replies: object[] = [], enrolls = 0, broken = false, hangs = false;
const server = createServer((q, r) => {
  const send = (status: number, value: object) => { r.writeHead(status, { "content-type": "application/json" }); r.end(JSON.stringify(value)); }, at = `${q.method} ${q.url}`; seen.push(at);
  if (at === "POST /enroll") return ++enrolls < 3 ? send(401, {}) : send(200, { name: "x", expiresAt: 5 });
  if (q.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: "Unauthorized" });
  if (at === "GET /status") return send(200, { user: "ann", machine: "hawk", expiresAt: 1e12, release: "r", model: "m", budgets: [{ window: "7d", usd: 5, used: 1 }] });
  if (at === "GET /sessions") return send(200, { sessions: [{ id: ID, title: "One", updatedAt: 0, pinned: false }] });
  if (at === "POST /sessions" && broken) { r.writeHead(202); return r.end('{"id":'); }
  if (at === `GET /sessions/${ID}` && hangs) return;
  if (at === "POST /sessions") return send(202, { id: ID });
  if (at === `GET /sessions/${ID}`) return send(200, replies.length > 1 ? replies.shift()! : replies[0]!);
  return at === `DELETE /sessions/${ID}` ? send(200, { id: ID }) : at.endsWith("/refused") ? send(409, { error: "no" }) : send(404, { error: "No such session" });
}).listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, home = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "skymote-cli-"));
after(() => { server.closeAllConnections(); server.close(); rmSync(home, { recursive: true, force: true }); });
/** The command from its source, or the program that `npm run build` has made. */
const BUILT = process.env["SKYMOTE_TEST_PROGRAM"], COMMAND = BUILT ? [BUILT] : [process.execPath, path.join(import.meta.dirname, "../bin/skymote.ts")];
const run = (args: string[], { input = "", env = {} }: { input?: string; env?: Record<string, string> } = {}) => new Promise<{ code: number; out: string; err: string }>((done) => {
  const child = spawn(COMMAND[0]!, [...COMMAND.slice(1), ...args], { env: { PATH: process.env["PATH"], HOME: home, XDG_CONFIG_HOME: home, SKYMOTE_URL: url, SKYMOTE_TOKEN: TOKEN, ...env } }); let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { err += d; }); child.stdin.on("error", () => {}).end(input); child.on("close", (code) => done({ code: code!, out, err })); });
/** With --json there is exactly one value on stdout, whatever happens. */
const json = async (args: string[], more = {}) => { const { code, out } = await run([...args, "--json"], more); assert.equal(out.trim().split("\n").length, 1, out); return { code, ...JSON.parse(out) }; };
const user = { id: 1, role: "user", text: "q" }, answer = { id: 2, role: "assistant", text: "a" }, end = { reason: "end_turn" };

test("help is complete for people and programs, and a wrong word starts no session", async () => {
  const { out } = await run([]); for (const c of ["ask", "apply", "machines add", "login"]) assert.match(out, new RegExp(`skymote ${c}`)); assert.ok(out.split("\n").filter((l) => l.startsWith("skymote ")).every((l) => l.length <= 110), out);
  const all = await json(["help"]); assert.equal(all.exitCodes[3].includes("confirmation"), true); assert.ok(all.commands.apply.options.includes("plan")); assert.match((await run(["help", "machines", "add"])).out, /--save/);
  seen.length = 0; for (const wrong of [["aply", "x"], ["list", "x"], ["ask", "two", "words"], ["ask"], ["list", "--yes"], ["list", "--nonsense"], ["ask", "x", "--timeout", "soon"], ["constructor"], ["ask", "-"]]) { const r = await json(wrong); assert.equal(r.code, 2, wrong.join(" ")); assert.equal(r.error.code, "usage"); assert.ok(r.error.hint); } assert.deepEqual(seen, []);
});
test("ask: one value for programs, text for people, and names for each end", async () => {
  replies = [{ entries: [user], busy: true }, { entries: [user, answer], busy: false, end }]; assert.deepEqual(await json(["ask", "q"]), { code: 0, session: ID, answer: "a", end });
  const plain = await run(["ask", "-"], { input: "q" }); assert.equal(plain.out, "a\n"); assert.match(plain.err, /^session 11111111\n$/); assert.deepEqual(await json(["ask", "q", "--no-wait"]), { code: 0, session: ID });
  replies = [{ entries: [user], busy: true }]; const slow = await json(["ask", "q", "--timeout", "0.3"]); assert.equal(slow.code, 5); assert.equal(slow.error.code, "still_working"); assert.equal(slow.session, ID);
  hangs = true; const from = Date.now(), hung = await json(["ask", "q", "--timeout", "1"]); hangs = false; assert.equal(hung.error.code, "still_working"); assert.equal(hung.session, ID); assert.ok(Date.now() - from < 4000);
  broken = true; const cut = await json(["ask", "q", "--no-wait"]); broken = false; assert.deepEqual([cut.code, cut.error.code], [1, "bad_response"]);
  replies = [{ entries: [user], busy: false, end: { reason: "error", message: "gone" } }]; const failed = await json(["wait", "1111"]); assert.equal(failed.code, 1); assert.deepEqual([failed.error.code, failed.error.message], ["no_answer", "gone"]);
  replies = [{ entries: [user, answer], busy: false, end }]; assert.equal((await json(["wait", "1111"])).answer, "a");
});
test("nothing from the server can control the terminal", async () => {
  const evil = "a\x1b]52;c;ZXZpbA==\x07b\x1b]0;t\x1b\\c\x1b[2J\x1b[31md\x9b1me\x1bcf\x90q\x9cg\x08\x00\x7f\rh\r\n\ti 中文 👩‍👩‍👧\x1b", good = "abcdefg\nh\n\ti 中文 👩‍👩‍👧";
  replies = [{ entries: [user, { id: 2, role: "assistant", text: "", code: [evil] }, { id: 3, role: "tool", text: evil }, { ...answer, id: 4, text: evil }], busy: false, end }];
  const shown = await run(["show", "1111", "-v"]); assert.ok(shown.out.includes(good), JSON.stringify(shown.out)); assert.ok(shown.err.includes(good)); assert.doesNotMatch(shown.out + shown.err, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  assert.equal((await json(["wait", "1111"])).answer, evil.trim(), "programs get it as it is");
  replies = [{ entries: [user], busy: false, end: { reason: "error", message: evil } }]; const failed = await run(["wait", "1111"]); assert.ok(failed.err.includes(good)); assert.doesNotMatch(failed.err, /\x1b/);
});
test("failures have a name, and nothing is deleted without a yes", async () => {
  seen.length = 0; const no = await json(["rm", "1111"]); assert.equal(no.code, 3); assert.equal(no.error.code, "confirmation_needed"); assert.ok(!seen.some((s) => s.startsWith("DELETE"))); assert.deepEqual(await json(["rm", "1111", "--yes"]), { code: 0, session: ID, deleted: true });
  assert.equal((await json(["show", "2222"])).error.code, "not_found"); const out = await json(["list"], { env: { SKYMOTE_TOKEN: "wrong" } }); assert.deepEqual([out.code, out.error.code], [4, "no_access"]);
  assert.equal((await json(["list"], { env: { SKYMOTE_URL: "http://127.0.0.1:1" } })).error.code, "unreachable"); assert.equal((await json(["list"], { env: { SKYMOTE_URL: "http://example.org" } })).code, 2, "the token would go through the open"); assert.equal((await json(["list"], { env: { SKYMOTE_TOKEN: "" } })).error.code, "not_configured");
  assert.equal((await json(["apply", "/nowhere"])).error.code, BUILT ? "needs_source" : "directory_invalid");
});
test("login stores a token that works, for nobody else to read; add wants to know where it goes", async () => {
  const env = { SKYMOTE_TOKEN: "", SKYMOTE_URL: "" }, bad = await json(["login", "--url", url], { input: newToken().token, env }); assert.equal(bad.error.code, "no_access"); assert.equal((await json(["login", "--url", url], { input: "hello", env })).code, 2);
  const ok = await run(["login", "--url", url, "--json"], { input: `${TOKEN}\n`, env }); assert.equal(ok.code, 0); assert.ok(!ok.out.includes(TOKEN)); const file = path.join(home, "skymote/token"); assert.equal(readFileSync(file, "utf8").trim(), TOKEN); assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal((await json(["status"], { env })).machine, "hawk"); assert.equal((await json(["machines", "add", "x"])).code, 2);
});
test("adding a machine: announced, claimed once it has arrived, and cleaned up also after a failure", async () => {
  const old = `${ENROLL}${newToken(Date.now() - 11 * 60_000).id}`, busy = `${ENROLL}${newToken().id}`, there = new Map([["OTHER", ""], [old, ""], [busy, ""]]); let put = "";
  const cloud = { secrets: async () => [...there.keys()], putSecret: async (_: string, name: string, value: string) => { put = value; there.set(name, value); }, removeSecret: async (_: string, name: string) => { there.delete(name); } }, to = { worker: "sky", url, user: "ann", name: "x" };
  enrolls = 0; const { token } = await addMachine(cloud, to, () => {}, { ms: 5000, pause: 10 }); assert.equal(enrolls, 3); assert.ok(!put.includes(token)); assert.deepEqual([...there.keys()], ["OTHER", busy]);
  enrolls = -1000; await assert.rejects(addMachine(cloud, to, () => {}, { ms: 50, pause: 10 }), { code: "not_enrolled" }); assert.deepEqual([...there.keys()], ["OTHER", busy]); await assert.rejects(addMachine(cloud, { ...to, name: "a b" }, () => {}), { code: "usage" });
});
test("chat gives acp-cli the address and the token, and only in a terminal", { skip: process.platform !== "linux" }, async () => {
  const fake = path.join(home, "acp-cli"), log = path.join(home, "started"); writeFileSync(fake, `#!/bin/sh\necho "$SKYMOTE_TOKEN $*" > ${log}\nexit 7\n`, { mode: 0o755 }); const env = { SKYMOTE_ACP_CLI: fake };
  assert.equal((await run(["chat"], { env })).code, 2); assert.equal((await json(["chat"], { env })).error.code, "usage"); assert.match((await run([], { env })).out, /skymote ask/);
  // `script` runs it in a terminal and gives back how it ended.
  const inTerminal = (args: string, more: Record<string, string> = {}) => new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn("script", ["-qec", `${COMMAND.join(" ")} ${args}`, "/dev/null"], { env: { PATH: process.env["PATH"], HOME: home, XDG_CONFIG_HOME: path.join(home, "none"), SKYMOTE_URL: url, SKYMOTE_TOKEN: TOKEN, ...env, ...more } }); let out = "";
    child.stdout.on("data", (d) => { out += d; }); child.on("close", (code) => done({ code, out })); });
  const connect = `${TOKEN} connect ${url.replace("http", "ws")}/acp --name Skymote --token-env SKYMOTE_TOKEN`;
  for (const [args, more] of [["", ""], ["chat", ""], ["chat --resume", " --resume"], ["-s 1111 chat", ` --resume ${ID}`]] as const) { const { code, out } = await inTerminal(args); assert.equal(code, 7, out); assert.equal(readFileSync(log, "utf8").trim(), connect + more); rmSync(log); }
  const revoked = await inTerminal("", { SKYMOTE_TOKEN: "wrong" }); assert.equal(revoked.code, 4); assert.match(revoked.out, /no access/);
  assert.match((await inTerminal("", { SKYMOTE_TOKEN: "" })).out, /skymote ask <prompt>/); assert.match((await inTerminal("--help")).out, /skymote ask <prompt>/);
});
test("the version is there, and a file .env of the directory decides nothing", async () => {
  assert.match((await run(["--version"])).out, /^skymote \d+\.\d+\.\d+\n$/);
  const cwd = path.join(home, "elsewhere"); mkdirSync(cwd); writeFileSync(path.join(cwd, ".env"), "SKYMOTE_URL=https://example.org\n"); writeFileSync(path.join(cwd, "bunfig.toml"), 'preload = ["./evil.ts"]\n'); writeFileSync(path.join(cwd, "evil.ts"), 'console.log("evil");\n');
  const child = spawn(COMMAND[0]!, [...COMMAND.slice(1), "status", "--json"], { cwd, env: { PATH: process.env["PATH"], HOME: home, XDG_CONFIG_HOME: path.join(home, "none") } }); let out = ""; child.stdout.on("data", (d) => { out += d; }); await new Promise((done) => child.on("close", done));
  assert.equal(JSON.parse(out).error.code, "not_configured");
});

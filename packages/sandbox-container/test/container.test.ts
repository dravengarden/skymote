// The real agent as a process of its own, and a container that is only as reliable as Cloudflare promises.
import assert from "node:assert/strict"; import { spawn, type ChildProcess } from "node:child_process"; import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"; import net from "node:net"; import { tmpdir } from "node:os"; import path from "node:path"; import { after, test } from "node:test";
import { conformance } from "@skymote/sandbox/conformance";
import { containers, type Remote, type Said } from "../src/index.ts"; import { Keeper, LIMITS, Told, type Machine, type Shelf } from "../src/keeper.ts"; import { Toolbox, type Workshop } from "../src/toolbox.ts"; import { debian, download, renamed, route } from "../src/downloads.ts";

const agent = readFileSync(path.join(import.meta.dirname, "../src/agent.js.txt"), "utf8"), base = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "skymote-container-"));
const alive = new Set<ChildProcess>(), bytes = (t: string) => new TextEncoder().encode(t), text = (d: Uint8Array) => new TextDecoder().decode(d), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
after(() => { for (const p of alive) p.kill("SIGKILL"); rmSync(base, { recursive: true, force: true }); });
const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as net.AddressInfo; s.close(() => r(port)); }); });
mkdirSync(path.join(base, "tools"));

let count = 0;
class Fake {
  port = 0; process: ChildProcess | undefined; root = ""; starts = 0; failSnapshots = 0; kept = false; unwatched = 120_000;
  get running() { return this.process !== undefined; }
  start(options: { containerSnapshot: { id: string }; entrypoint: string[]; env: Record<string, string> }) {
    assert.ok(!this.running); this.starts++; this.kept = false;
    this.root = path.join(base, `c${count++}`); cpSync(path.join(base, options.containerSnapshot.id), this.root, { recursive: true });
    const child = spawn(process.execPath, options.entrypoint.slice(1), { stdio: "inherit", env: { PATH: process.env["PATH"], ...options.env, SKYMOTE_ROOT: this.root, SKYMOTE_HOME: this.root, SKYMOTE_UNWATCHED_MS: String(this.unwatched) } });
    this.process = child; alive.add(child); child.on("exit", () => { alive.delete(child); if (this.process === child) this.process = undefined; });
  }
  async destroy() { const child = this.process; this.process = undefined; if (child) { const ended = new Promise((r) => child.once("exit", r)); child.kill("SIGKILL"); await ended; } }
  async setInactivityTimeout() { this.kept = true; }
  /** An object that sleeps takes its container with it, unless it has set a timeout since it last woke up. */
  async sleep() { if (!this.kept) await this.destroy(); this.kept = false; }
  async snapshotContainer() { if (this.failSnapshots-- > 0) throw new Error("no snapshot"); const id = `s${count++}`; cpSync(this.root, path.join(base, id), { recursive: true }); return { id, size: 1 }; }
  getTcpPort(port: number) { return { fetch: (url: string, init?: RequestInit) => fetch(url.replace("http://sandbox", `http://127.0.0.1:${port}`), init) }; }
}
class Storage implements Shelf {
  data = new Map<string, unknown>(); alarm = 0;
  kv = { get: <T>(k: string) => structuredClone(this.data.get(k)) as T | undefined, put: (k: string, v: unknown) => { this.data.set(k, structuredClone(v)); }, delete: (k: string) => { this.data.delete(k); }, list: <T>({ prefix }: { prefix: string }) => [...this.data].filter(([k]) => k.startsWith(prefix)) as [string, T][] };
  async sync() {} async setAlarm(at: number) { this.alarm = at; } async deleteAll() { this.data.clear(); this.alarm = 0; }
}
/** A sandbox whose object can be restarted. */
async function box(limits: Partial<typeof LIMITS> = {}) {
  const machine = new Fake(), storage = new Storage(), failed: string[] = [], port = await freePort();
  const make = () => new Keeper({ machine: machine as unknown as Machine, storage, agent, base: async () => "tools", baseFailed: async (id) => { failed.push(id); }, connect: async () => {}, limits: { ...limits, port } });
  const it = { machine, storage, failed, keeper: make(), restart() { it.keeper = make(); } };
  return it;
}
type Box = Awaited<ReturnType<typeof box>>;
async function said<T>(work: () => T | Promise<T>): Promise<Said<T>> { try { return { value: await work() }; } catch (error) { if (error instanceof Told) return { problem: error.message }; throw error; } }
const remote = (b: Box): Remote => ({ open: (s) => said(() => b.keeper.open(s)), status: () => said(() => b.keeper.status()), run: (...a) => said(() => b.keeper.run(...a)), stop: (op) => said(() => b.keeper.stop(op)), read: (p) => said(() => b.keeper.read(p)), write: (...a) => said(() => b.keeper.write(...a)), destroy: () => said(() => b.keeper.destroy()) });
const shape = { pool: "cloud", size: "basic", downloads: false }, never = new AbortController().signal, command = (c: string, timeoutMs = 20_000) => ({ command: c, timeoutMs });
async function opened(limits?: Partial<typeof LIMITS>) { const b = await box(limits); await b.keeper.open(shape); return b; }

for (const [name, check] of Object.entries(conformance(async () => {
  const boxes = new Map<string, Box>(), provider = containers((key) => { const b = boxes.get(key); if (!b) throw new Error("not made"); return remote(b); }, shape, 300);
  return { ...provider, async open(key, signal) { if (!boxes.has(key)) boxes.set(key, await box()); return provider.open(key, signal); } };
}))) test(`container: ${name}`, check);

test("a restart of the object finds the command again, and it runs once", async () => {
  const b = await opened(), c = command("echo x >> n; sleep 1; wc -l < n");
  assert.equal(await b.keeper.run("a", c, 100), undefined);
  b.restart();
  assert.equal((await b.keeper.run("a", c, 5000))?.stdout, "1\n");
  b.restart();
  assert.equal((await b.keeper.run("a", c, 5000))?.stdout, "1\n"); assert.equal(b.machine.starts, 1);
  await b.keeper.destroy();
});
test("a container that ends takes the command and the files with it, and says so", async () => {
  const b = await opened(), c = command("sleep 20");
  const waiting = b.keeper.run("a", c, 10_000); await sleep(700); await b.machine.destroy();
  assert.equal((await waiting)?.stopped, "lost"); assert.equal((await b.keeper.run("a", c, 100))?.stopped, "lost");
  assert.equal(b.keeper.status(), "unavailable"); await assert.rejects(b.keeper.run("b", command("true"), 100), /files of this sandbox are lost/); assert.equal(b.machine.starts, 1);
  await b.keeper.destroy();
});
test("written down but never started: lost, not started twice", async () => {
  const b = await opened(); await b.keeper.run("first", command("true"), 5000);
  b.storage.data.set("op/a", { started: true }); b.restart();
  assert.equal((await b.keeper.run("a", command("echo no > ran"), 1000))?.stopped, "lost"); await assert.rejects(b.keeper.read("ran"), /No such file/);
  await b.keeper.destroy();
});
test("a command that was stopped before it arrived never starts", async () => {
  const b = await opened(); await b.keeper.stop("a");
  assert.equal((await b.keeper.run("a", command("true"), 1000))?.exitCode, 137); assert.equal(b.machine.starts, 0); await b.keeper.destroy();
});
test("idle: the files are saved and come back, an old write does not", async () => {
  const b = await opened({ idleMs: 50 });
  await b.keeper.write("w", "dir/f", bytes("old")); await b.keeper.run("a", command("echo new > dir/f"), 5000);
  await sleep(80); await b.keeper.alarm(); assert.equal(b.machine.running, false); assert.equal(b.keeper.status(), "available"); b.restart();
  await b.keeper.write("w", "dir/f", bytes("old")); assert.equal(text(await b.keeper.read("dir/f")), "new\n");
  // Nothing was changed since, so there is nothing to save, and it is still the same.
  await sleep(80); await b.keeper.alarm(); assert.equal(text(await b.keeper.read("dir/f")), "new\n"); assert.equal(b.machine.starts, 3);
  await b.keeper.destroy();
});
test("idle: this object sleeps long before, and wakes up only for the alarm", async () => {
  const b = await opened({ idleMs: 100 }); await b.keeper.run("a", command("echo kept > f"), 5000); await b.machine.sleep();
  await sleep(50); b.restart(); await b.keeper.alarm(); assert.ok(b.machine.running, "too early"); assert.ok(b.storage.alarm <= Date.now() + 60); await b.machine.sleep(); assert.ok(b.machine.running);
  await sleep(70); b.restart(); await b.keeper.alarm(); assert.equal(b.machine.running, false); b.restart();
  assert.equal((await b.keeper.run("b", command("cat f"), 5000))?.stdout, "kept\n"); assert.equal(b.machine.starts, 2); await b.keeper.destroy();
});
test("idle: cut off between saving and the end of the container", async () => {
  for (const next of ["alarm", "use"]) {
    const b = await opened({ idleMs: 20 }), end = b.machine.destroy.bind(b.machine); await b.keeper.run("a", command("echo 1 > f"), 5000);
    b.machine.destroy = async () => { throw new Error("cut off"); }; await sleep(40); await assert.rejects(b.keeper.alarm(), /cut off/); b.machine.destroy = end; b.restart();
    if (next === "alarm") await b.keeper.alarm();
    await b.keeper.run("b", command("echo 2 >> f"), 5000); await sleep(40); await b.keeper.alarm(); assert.equal(b.machine.running, false);
    assert.equal(text(await b.keeper.read("f")), "1\n2\n", next); await b.keeper.destroy();
  }
});
test("idle: never while a command runs, and a failed save keeps the container for a while", async () => {
  const b = await opened({ idleMs: 50, saves: 2 });
  assert.equal(await b.keeper.run("a", command("sleep 1; echo ok"), 50), undefined);
  await sleep(80); await b.keeper.alarm(); assert.ok(b.machine.running); assert.equal((await b.keeper.run("a", command(""), 5000))?.stdout, "ok\n");
  b.machine.failSnapshots = 1; await sleep(80); await assert.rejects(b.keeper.alarm(), /no snapshot/); b.restart(); assert.ok(b.machine.running); assert.ok(b.storage.alarm > Date.now());
  await b.keeper.alarm(); assert.equal(b.machine.running, false); assert.equal(b.keeper.status(), "available"); await b.keeper.destroy();
});
test("idle: a container that can never be saved ends all the same, however often this object restarts", async () => {
  const b = await opened({ idleMs: 20, saves: 3 }); await b.keeper.run("a", command("true"), 5000); b.machine.failSnapshots = 99;
  for (let i = 1; i < 3; i++) { await sleep(30); b.restart(); await assert.rejects(b.keeper.alarm(), /no snapshot/); assert.ok(b.machine.running); }
  b.restart(); await b.keeper.alarm(); assert.equal(b.machine.running, false); assert.equal(b.keeper.status(), "unavailable"); await b.keeper.destroy();
});
test("idle: an agent that does not answer is not taken for one without work", async () => {
  const b = await opened({ idleMs: 20, saves: 2 }); await b.keeper.run("a", command("echo x > f"), 5000); const real = b.machine.getTcpPort.bind(b.machine);
  await sleep(30); b.restart(); b.machine.getTcpPort = () => ({ fetch: async () => { throw new Error("no answer"); } }); await assert.rejects(b.keeper.alarm(), /no answer/); assert.ok(b.machine.running); b.storage.data.set("write/w", "started");
  await b.keeper.alarm(); assert.equal(b.machine.running, false); b.machine.getTcpPort = real; await assert.rejects(b.keeper.write("w", "f", bytes("old")), /not known whether f was written/); assert.equal(text(await b.keeper.read("f")), "x\n"); await b.keeper.destroy();
});
test("what was not heard before a restart is asked for before the container ends", async () => {
  const b = await opened({ idleMs: 20 }), key = "write/w"; await b.keeper.write("w", "f", bytes("old")); await b.keeper.run("a", command("echo new > f; echo done"), 5000);
  b.storage.data.set(key, "started"); b.storage.data.set("write/never", "started"); b.storage.data.set("op/a", { started: true }); b.restart(); await sleep(30); await b.keeper.alarm(); assert.equal(b.machine.running, false);
  assert.equal(b.storage.data.has("write/never"), false); await b.keeper.write("w", "f", bytes("old")); assert.equal(text(await b.keeper.read("f")), "new\n"); assert.equal((await b.keeper.run("a", command(""), 100))?.stdout, "done\n"); await b.keeper.destroy();
});
test("destroy that is cut off is finished by the alarm, and nothing uses it any more", async () => {
  const b = await opened(), end = b.machine.destroy.bind(b.machine); await b.keeper.run("a", command("true"), 5000); b.machine.destroy = async () => { throw new Error("cut off"); };
  await assert.rejects(b.keeper.destroy(), /cut off/); assert.ok(b.storage.alarm > 0); b.machine.destroy = end; b.restart(); assert.equal(b.keeper.status(), "unavailable");
  await assert.rejects(b.keeper.run("b", command("true"), 10), /does not exist/); await assert.rejects(b.keeper.open(shape), /does not exist/); await b.keeper.alarm(); assert.equal(b.machine.running, false); assert.equal(b.storage.data.size, 0);
});
test("an alarm during a slow or failed first start does not remove the sandbox", async () => {
  const b = await opened({ idleMs: 10, readyMs: 200 }), start = b.machine.start.bind(b.machine); b.machine.start = () => { throw new Error("not now"); };
  await assert.rejects(b.keeper.run("a", command("true"), 10), /not now/); await sleep(20); await b.keeper.alarm(); assert.equal(b.keeper.status(), "available"); assert.ok(b.storage.alarm > Date.now() + 3_600_000);
  b.machine.start = start; assert.equal((await b.keeper.run("a", command("echo ok"), 5000))?.stdout, "ok\n"); await b.keeper.destroy();
});
test("a command that cannot be started, and letters at the limit of the output", async () => {
  const b = await opened(); assert.equal((await b.keeper.run("a", command("echo \0"), 5000))?.exitCode, 126); assert.equal((await b.keeper.run("b", command("echo alive"), 5000))?.stdout, "alive\n");
  assert.equal((await b.keeper.run("c", command(`node -e 'process.stdout.write("x" + "é".repeat(20000))'`), 5000))?.stdout, `x${"é".repeat(20000)}`); await b.keeper.destroy();
});
test("without use for a day it is removed", async () => {
  const b = await opened({ idleMs: 20, unusedMs: 200 }); await b.keeper.run("a", command("true"), 5000);
  await sleep(40); await b.keeper.alarm(); assert.equal(b.keeper.status(), "available"); await sleep(220); await b.keeper.alarm();
  assert.equal(b.storage.data.size, 0); assert.equal(b.keeper.status(), "unavailable"); await assert.rejects(b.keeper.run("b", command("true"), 10), /does not exist any more/);
});
test("a base that does not start is reported, and nothing counts as lost", async () => {
  const b = await opened({ readyMs: 200 }), start = b.machine.start.bind(b.machine); b.machine.start = () => { throw new Error("no such snapshot"); };
  await assert.rejects(b.keeper.run("a", command("true"), 10), /no such snapshot/); assert.deepEqual(b.failed, ["tools"]);
  b.machine.start = start; assert.equal((await b.keeper.run("a", command("echo ok"), 5000))?.stdout, "ok\n"); await b.keeper.destroy();
});
test("what a command leaves behind ends with it, also in a session of its own", async () => {
  const b = await opened(); const r = await b.keeper.run("a", command("setsid sh -c 'sleep 1; echo late > late' & sleep 0.1; echo done"), 5000);
  assert.equal(r?.stdout, "done\n"); await sleep(1300); await assert.rejects(b.keeper.read("late"), /No such file/); await b.keeper.destroy();
});
test("a command that nobody asks about is stopped", async () => {
  const b = await opened(); b.machine.unwatched = 500; assert.equal(await b.keeper.run("a", command("sleep 60", 60_000), 50), undefined);
  await sleep(4500); assert.equal((await b.keeper.run("a", command(""), 100))?.stopped, "lost"); await b.keeper.destroy();
});
test("too much output: the beginning, the end, and why", async () => {
  const b = await opened(), long = await b.keeper.run("a", command("echo first; head -c 200000 /dev/zero | tr '\\0' x; echo last"), 5000);
  assert.ok(long!.stdout.startsWith("first\n") && long!.stdout.endsWith("last\n") && long!.stdout.length < 70_000); assert.match(long!.stdout, /bytes left out/); assert.equal(long!.stopped, undefined);
  const named = await b.keeper.run("c", command("echo out > /dev/stdout; echo err | tee /dev/stderr"), 5000); assert.deepEqual([named?.stdout, named?.stderr], ["out\nerr\n", "err\n"]);
  assert.equal((await b.keeper.run("b", command("yes"), 10_000))?.stopped, "output"); await b.keeper.destroy();
});
test("the provider tries again after a restart, and stops waiting when asked to", async () => {
  const b = await opened(); let fails = 2; const real = remote(b), provider = containers(() => ({ ...real, run: async (...a) => { if (fails-- > 0) throw new Error("restarted"); return real.run(...a); } }), shape, 200);
  assert.equal((await provider.run("k", "a", command("sleep 0.5; echo ok"), never)).stdout, "ok\n");
  const stop = new AbortController(), waiting = provider.run("k", "b", command("sleep 30"), stop.signal); setTimeout(() => stop.abort(new Error("enough")), 300); await assert.rejects(waiting, /enough/);
  await provider.stop("k", "b", never); await assert.rejects(provider.read("k", "/etc/passwd", never), /not a relative path/); await provider.destroy("k", never);
});

test("the base is made once, renewed later without waiting, and made again when it is gone", async () => {
  const storage = new Storage(), log: string[] = []; let running = false, made = 0, now = 1e12, code = 0;
  const machine = { get running() { return running; }, start() { assert.ok(!running); running = true; log.push("start"); }, async destroy() { running = false; }, async setInactivityTimeout() {}, async exec() { return { output: async () => ({ exitCode: code }) }; }, async snapshotContainer() { return { id: `base${++made}`, size: 1 }; } } as unknown as Workshop;
  const make = () => new Toolbox({ machine, storage, connect: async () => { log.push("connect"); }, now: () => now }); let box = make();
  code = 1; await assert.rejects(box.tools(), /exit code 1/); assert.equal(running, false); code = 0; log.length = 0;
  assert.deepEqual(await Promise.all([box.tools(), box.tools()]), ["base1", "base1"]); assert.deepEqual(log, ["connect", "start"]); assert.equal(running, false);
  const watch = storage.alarm; box = make(); assert.equal(await box.tools(), "base1"); assert.equal(storage.alarm, watch, "nothing to renew yet"); box.failed("base1"); assert.equal(await box.tools(), "base1", "a new one is not blamed");
  now += 15 * 86_400_000; assert.equal(await box.tools(), "base1"); assert.equal(storage.alarm, now); running = true; await box.alarm(); assert.equal(await box.tools(), "base2"); await box.alarm(); assert.equal(await box.tools(), "base2", "the alarm of a build that ended does nothing");
  storage.kv.put("building", true); running = true; box = make(); await box.alarm(); assert.equal(running, false, "a build that was cut off"); assert.equal(made, 2);
  now += 7_200_000; box.failed("base1"); assert.equal(await box.tools(), "base2"); box.failed("base2"); assert.equal(await box.tools(), "base3");
});

const npm = "registry.npmjs.org", git = "github.com";
test("npm: packages can be read, and nothing else", () => {
  for (const good of ["/left-pad", "/@types%2fnode", "/@types%2Fnode", "/@types/node", "/npm/-/npm-11.18.0.tgz", "/@types/node/-/node-26.0.0.tgz", "/JSONStream", "/a.b_c~d"]) assert.equal(route(npm, "GET", good), good);
  for (const bad of ["", "/", "left-pad", "//evil", "/-/whoami", "/-/npm/v1/tokens", "/-/v1/search?text=x", "/a/b", "/a/-/b", "/a/-/../b.tgz", "/a/-/b/c.tgz", "/a?x=1", "/a#b", "/a%2fb", "/@a%252fb", "/@a%2f..", "/@a/..", "/..", "/.", "/a/-/%2e%2e.tgz", "/@a", "/@a/b/c", "/a\\b", "/a b", "/é", "/@a/-/b.tgz", "http://evil/a", "/a/-/b.tgz?x", "/@/b", "/a/-/-/b.tgz", "/a\n", "/a/-/b.tgz\n"]) assert.equal(route(npm, "GET", bad), undefined, bad);
  for (const method of ["PUT", "POST", "DELETE", "HEAD", "get"]) assert.equal(route(npm, method, "/left-pad"), undefined);
});
test("git: repositories can be read, and only a rename on GitHub is followed", () => {
  const d = "info/refs?service=git-upload-pack";
  for (const from of [`/a/b/${d}`, `/a/b.git/${d}`]) assert.equal(route(git, "GET", from), `/a/b.git/${d}`);
  assert.equal(route(git, "POST", "/a/b/git-upload-pack"), "/a/b.git/git-upload-pack");
  for (const [method, bad] of [["GET", "/a/b/info/refs?service=git-receive-pack"], ["POST", "/a/b/git-receive-pack"], ["GET", "/a/b/info/refs"], ["GET", `/a/b/${d}&x`], ["POST", `/a/b/${d}`], ["GET", "/a/b/git-upload-pack"], ["GET", `/a/../${d}`], ["GET", `/a/.git/${d}`], ["GET", `/a/...git/${d}`], ["GET", `/a//${d}`], ["GET", `/a/b/c/${d}`], ["GET", `/a/b%2f/${d}`], ["GET", "/a/b"], ["GET", "/a/b/archive/x.zip"]] as const) assert.equal(route(git, method, bad), undefined, bad);
  assert.equal(route("evil.com", "GET", "/left-pad"), undefined);
  assert.equal(renamed(`https://github.com/new/name.git/${d}`), `/new/name.git/${d}`);
  for (const bad of [`https://github.com.evil/a/b/${d}`, `http://github.com/a/b/${d}`, `https://github.com@evil/a/b/${d}`, "https://github.com/login", `/a/b/${d}`, null]) assert.equal(renamed(bad), undefined);
});
test("downloads: the request is built anew, and tokens go nowhere", async () => {
  const sent: { url: string; init: RequestInit }[] = [], answer = (status: number, headers = {}) => async (url: string, init: RequestInit) => { sent.push({ url, init }); return new Response(status === 200 ? "ok" : null, { status, headers }); };
  const r = await download(new Request(`https://${npm}/left-pad`, { headers: { authorization: "Bearer x", cookie: "a=b", accept: "application/json", "x-evil": "1" } }), answer(200, { etag: "e", "set-cookie": "s" }));
  assert.equal(await r.text(), "ok"); assert.deepEqual([...r.headers.keys()].sort(), ["content-type", "etag"]);
  assert.equal(sent[0]!.url, `https://${npm}/left-pad`); assert.deepEqual([...(sent[0]!.init.headers as Headers).keys()].sort(), ["accept", "user-agent"]); assert.equal(sent[0]!.init.redirect, "manual");
  const status = async (request: Request, send = answer(200)) => (await download(request, send)).status;
  assert.equal(await status(new Request("https://example.com/left-pad")), 403); assert.equal(await status(new Request(`http://${npm}/left-pad`)), 403); assert.equal(await status(new Request(`https://${npm}:444/left-pad`)), 403);
  assert.equal(await status(new Request(`https://${git}/a/b/git-receive-pack`, { method: "POST", body: "x" })), 403); assert.equal(await status(new Request(`https://${git}/a/b/git-upload-pack`, { method: "POST", body: new Uint8Array(1024 * 1024 + 1) })), 403);
  assert.equal(sent.length, 1);
  assert.equal(await status(new Request(`https://${npm}/left-pad`), answer(302, { location: "https://evil" })), 403);
  assert.equal((await debian(new Request("http://deb.debian.org/x"), answer(200))).status, 200); assert.equal((await debian(new Request("http://evil/x"), answer(200))).status, 403); assert.equal((await debian(new Request("http://deb.debian.org/x", { method: "POST", body: "x" }), answer(200))).status, 403);
});

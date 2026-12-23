import assert from "node:assert/strict"; import { test } from "node:test"; import { Connection, type Socket } from "../src/connection.ts";
type Fake = Socket & { got: any[]; closed: boolean; emit(type: string, data?: unknown): void };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms)), signal = new AbortController().signal;
/** A machine that answers with `answer`, or not at all. */
function setup(answer: (m: any, n: number) => object | undefined, options = {}) {
  const sockets: Fake[] = []; let down = false;
  const c = new Connection({ pingMs: 20, silenceMs: 90, idleMs: 60, connectMs: 100, attempts: 3, ...options, connect: async () => {
    if (down) throw new Error("down"); const on: [string, (e: any) => void][] = [], n = sockets.length;
    const s: Fake = { got: [], closed: false, close() { this.closed = true; }, addEventListener: (t, f) => { on.push([t, f]); }, emit: (t, data) => { for (const [x, f] of on) if (x === t) f({ data }); },
      send(d) { if (d === "ping") { if (n > 0 || answer({}, -1)) this.emit("message", "pong"); return; } void (async () => { const m = JSON.parse(typeof d === "string" ? d : await new Response(new Blob([d as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"))).text()); s.got.push(m); const a = answer(m, n); if (a) s.emit("message", JSON.stringify({ id: m.id, ...a })); })(); } };
    sockets.push(s); return s; } });
  return { c, sockets, down: (v: boolean) => { down = v; } };
}
test("answers find their request, refusals are not repeated, idle connections close", async () => {
  const { c, sockets } = setup((m) => m.do === "no" ? { status: 422, error: "never" } : { ok: { v: m.v } }); const r = await Promise.all([1, 2, 3].map((v) => c.call({ do: "x", v }, signal)));
  assert.deepEqual(r, [{ v: 1 }, { v: 2 }, { v: 3 }]); await assert.rejects(c.call({ do: "no" }, signal), /never/); assert.equal(sockets.length, 1); assert.equal(sockets[0]!.got.length, 4); await wait(150); assert.ok(sockets[0]!.closed); assert.deepEqual(await c.call({ do: "x", v: 4 }, signal), { v: 4 }); assert.equal(sockets.length, 2); c.close(); assert.ok(sockets[1]!.closed);
});
test("without an answer, all is sent again on a new connection: closed, or silent", async () => {
  for (const silent of [false, true]) { const { c, sockets } = setup((_, n) => n === -1 ? undefined : n === 0 ? undefined : { ok: { n } }); const all = [c.call({ do: "a" }, signal), c.call({ do: "b" }, signal)]; await wait(10); if (!silent) sockets[0]!.emit("close"); assert.deepEqual(await Promise.all(all), [{ n: 1 }, { n: 1 }]); assert.equal(sockets.length, 2); assert.deepEqual(sockets[1]!.got.map((m) => m.do).sort(), ["a", "b"]); c.close(); }
});
test("a machine that is gone: an error after some attempts, and none while nobody asks", async () => {
  const { c, sockets, down } = setup(() => ({ ok: {} })); down(true); c.open(); await wait(400); await assert.rejects(c.call({ do: "a" }, signal), /not reachable: down/); down(false); assert.deepEqual(await c.call({ do: "a" }, signal), {}); assert.equal(sockets.length, 1); c.close();
});
test("aborting ends the waiting at once", async () => { const { c } = setup((_, n) => n === -1 ? { ok: {} } : undefined), a = new AbortController(), p = c.call({ do: "a" }, a.signal); await wait(5); a.abort(new Error("enough")); await assert.rejects(p, /enough/); await assert.rejects(c.call({ do: "a" }, a.signal), /enough/); c.close(); });
test("the same content is sent once, unless the machine has forgotten it", async () => {
  let forget = false; const { c, sockets } = setup((m) => m.sha256 && forget ? { status: 409, error: "Send the data" } : { ok: {} }), data = new Uint8Array(5000).fill(7), kinds = () => sockets[0]!.got.map((m) => m.data ? "data" : m.sha256 ? "hash" : "none");
  await c.call({ do: "write" }, signal, data); await c.call({ do: "write" }, signal, data.slice()); await c.call({ do: "write" }, signal, new Uint8Array(10)); forget = true; await c.call({ do: "write" }, signal, data); assert.deepEqual(kinds(), ["data", "hash", "data", "hash", "data"]); c.close();
});
/** Like `setup`, but `made` decides what each connection does. */
function scripted(made: (n: number, s: Fake) => unknown, options = {}) {
  const sockets: Fake[] = [];
  const c = new Connection({ pingMs: 20, silenceMs: 90, idleMs: 5000, connectMs: 100, attempts: 3, ...options, connect: async () => {
    const on: [string, (e: any) => void][] = [], s: Fake = { got: [], closed: false, close() { this.closed = true; }, addEventListener: (t, f) => { on.push([t, f]); }, emit: (t, data) => { for (const [x, f] of on) if (x === t) f({ data }); },
      send(d) { if (d === "ping") return this.emit("message", "pong"); const m = JSON.parse(d as string); this.got.push(m); queueMicrotask(() => this.emit("message", JSON.stringify({ id: m.id, ok: {} }))); } };
    sockets.push(s); await made(sockets.length - 1, s); return s; } });
  return { c, sockets };
}
test("a request survives a socket that fails while sending", async () => {
  const { c, sockets } = scripted((n, s) => { if (n === 0) s.send = () => { throw new Error("closing"); }; }); assert.deepEqual(await c.call({ do: "a" }, signal), {}); assert.equal(sockets.length, 2); c.close();
});
test("connections that end, or send nonsense, instead of an answer: fewer and fewer attempts, then an error", async () => {
  for (const instead of ["close", "message"]) { const { c, sockets } = scripted((_, s) => { s.send = () => queueMicrotask(() => s.emit(instead, "nonsense")); }), t = Date.now(); await assert.rejects(c.call({ do: "a" }, signal), /not reachable/); assert.equal(sockets.length, 3); assert.ok(Date.now() - t > 300); c.close(); }
});
test("a connection nobody needs any more is closed as soon as it is made", async () => {
  const { c, sockets } = scripted(() => wait(30)); c.open(); await wait(5); c.close(); await wait(60); assert.equal(sockets.length, 1); assert.ok(sockets[0]!.closed); assert.deepEqual(await c.call({ do: "a" }, signal), {}); assert.equal(sockets.length, 2); c.close();
});
test("a late connection whose closing fails harms nobody", async () => {
  const { c } = scripted(async (n, s) => { if (n === 0) { s.close = () => { throw new Error("no"); }; await wait(60); } }, { connectMs: 30 }); assert.deepEqual(await c.call({ do: "a" }, signal), {}); await wait(50); c.close();
});

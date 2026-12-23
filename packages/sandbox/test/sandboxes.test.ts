import assert from "node:assert/strict"; import { test } from "node:test";
import { conformance } from "../src/conformance.ts"; import { withDeadline, Sandboxes, SQL, type SandboxProvider } from "../src/index.ts"; import { memoryProvider } from "../src/memory.ts";
import { memoryStore, scans } from "./sqlite.ts";

for (const [name, run] of Object.entries(conformance(memoryProvider))) test(`memory provider: ${name}`, run);

let n = 0; const at = (script = "s", call = `c${++n}`) => ({ script, call });
const setup = (o: Partial<ConstructorParameters<typeof Sandboxes>[0]> = {}, provider: SandboxProvider = memoryProvider()) => {
  const store = o.store ?? memoryStore(); const options = { store, pools: { mem: { provider, about: "test", max: 2 } }, principal: "me", ...o };
  return { store, provider, options, boxes: new Sandboxes(options) };
};

test("no statement scans a table", () => { const { store } = setup(); for (const q of Object.values(SQL)) assert.deepEqual(scans((store as ReturnType<typeof memoryStore>).db, q), [], q); });
test("pool limit holds for parallel creates and is freed by destroy", async () => {
  const { boxes } = setup(); const r = await Promise.allSettled(["a", "b", "c"].map((id) => boxes.create(at(), { id })));
  assert.deepEqual(r.map((x) => x.status), ["fulfilled", "fulfilled", "rejected"]);
  assert.equal((await boxes.list(at())).pools[0]!.free, 0); await boxes.destroy(at(), { id: "a" }); await boxes.create(at(), { id: "c" });
  await boxes.create(at(), { id: "c" }); assert.deepEqual((await boxes.list(at())).sandboxes.map((s) => s.id), ["b", "c"]);
});
test("call 101 is refused and at most 10 run at once, also in a new process", async () => {
  let now = 0, peak = 0; const mem = memoryProvider();
  const provider: SandboxProvider = { ...mem, async run(ref, op, c, s) { peak = Math.max(peak, ++now); await new Promise((r) => setTimeout(r, 3)); now--; return mem.run(ref, op, c, s); } };
  const { boxes, options } = setup({}, provider); await boxes.create(at("q", "0"), { id: "a" });
  await Promise.all(Array.from({ length: 98 }, (_, i) => boxes.exec(at("q", `x${i}`), { id: "a", command: "echo" }))); assert.equal(peak, 10);
  const again = new Sandboxes(options); await again.exec(at("q", "100"), { id: "a", command: "echo" });
  await assert.rejects(again.exec(at("q", "101"), { id: "a", command: "echo" }), /used all 100/); await again.exec(at("other"), { id: "a", command: "echo" });
});
test("after a restart a running call keeps its slot and its command runs once", async () => {
  const { boxes, options, provider } = setup({ limits: { callsAtOnce: 1 } }); await boxes.create(at(), { id: "a" });
  const id = at("r", "1"), first = boxes.exec(id, { id: "a", command: "sleep 0.2 && echo done" }); await new Promise((r) => setTimeout(r, 20));
  const next = new Sandboxes(options), order: string[] = [];
  const other = next.exec(at("r", "2"), { id: "a", command: "echo x" }).then(() => order.push("2")); const same = next.exec(id, { id: "a", command: "sleep 0.2 && echo done" }).then((r) => { order.push("1"); return r; });
  assert.equal((await same).stdout, "done\n"); await other; await first.catch(() => {}); assert.deepEqual(order, ["1", "2"]);
  assert.equal((provider as ReturnType<typeof memoryProvider>).started.filter((o) => o === "r/1").length, 1);
});
test("an aborted command is stopped at the provider", async () => {
  const stops: string[] = [], mem = memoryProvider(); const { boxes } = setup({}, { ...mem, stop: async (r, op, s) => { stops.push(op); return mem.stop(r, op, s); } }); await boxes.create(at(), { id: "a" });
  const c = new AbortController(), id = at("z", "1"), p = boxes.exec(id, { id: "a", command: "sleep 30" }, c.signal); setTimeout(() => c.abort(new Error("ended")), 20);
  await assert.rejects(p, /ended/); assert.deepEqual(stops, ["z/1"]);
});
test("endScript stops commands left by an earlier process", async () => {
  const stops: string[] = [], mem = memoryProvider(); const { boxes, options } = setup({}, { ...mem, stop: async (r, op, s) => { stops.push(op); return mem.stop(r, op, s); } }); await boxes.create(at(), { id: "a" });
  const lost = boxes.exec(at("dead", "1"), { id: "a", command: "sleep 30" }).catch(() => {}); await new Promise((r) => setTimeout(r, 10));
  await new Sandboxes(options).endScript("dead"); await lost; assert.deepEqual(stops, ["dead/1"]);
});
test("limits on time, file size and output", async () => {
  const { boxes } = setup({ limits: { fileBytes: 10, returnedChars: 20 } }); await boxes.create(at(), { id: "a" });
  await assert.rejects(boxes.exec(at(), { id: "a", command: "echo", timeoutMs: 600_001 }), /timeout_ms/); await assert.rejects(boxes.write(at(), { id: "a", path: "f", content: "x".repeat(11) }), /more than the limit/);
  const r = await boxes.exec(at(), { id: "a", command: `echo ${"y".repeat(100)}` }); assert.match(r.stdout, /81 characters left out/);
  assert.equal((await boxes.exec(at(), { id: "a", command: "exit 4" })).exitCode, 4);
});
test("the policy is asked at every call", async () => {
  let allow = true; const { boxes } = setup({ policy: () => allow }); await boxes.create(at(), { id: "a" }); allow = false; await assert.rejects(boxes.exec(at(), { id: "a", command: "echo" }), /Not allowed/);
});
test("a provider that never answers meets the deadline, and destroyAll reports it", async () => {
  const never = () => new Promise<never>(() => {}); const { boxes } = setup({ limits: { requestMs: 30, statusMs: 30 } }, { ...memoryProvider(), destroy: never, status: never });
  await boxes.create(at(), { id: "a" }); assert.equal((await boxes.list(at())).sandboxes[0]!.status, "unknown"); assert.deepEqual(await boxes.destroyAll(), ["a"]);
  await assert.rejects(withDeadline(10, undefined, "x", never), /did not answer/);
});
test("a result lost after the call ended is fetched again without a second run", async () => {
  const { boxes, options, provider } = setup(); await boxes.create(at(), { id: "a" }); const id = at("l", "1");
  await boxes.exec(id, { id: "a", command: "echo once" }); assert.equal((await new Sandboxes(options).exec(id, { id: "a", command: "echo once" })).stdout, "once\n");
  assert.equal((provider as ReturnType<typeof memoryProvider>).started.length, 1); await boxes.endScript("l");
});
test("install: after a failure nothing new starts, and its deadline also covers loading", async () => {
  const mem = memoryProvider(); let started = 0, ended = 0; const files = Array.from({ length: 20 }, (_, i) => ({ path: `f${i}`, data: new Uint8Array(1) }));
  const { boxes } = setup({ limits: { requestMs: 60 } }, { ...mem, async write() { const n = started++; await new Promise((r) => setTimeout(r, n ? 20 : 1)); ended++; if (!n) throw new Error("disk full"); } }); await boxes.create(at(), { id: "a" });
  await assert.rejects(boxes.install(at(), { id: "a", to: "d" }, async () => files), /disk full/); assert.equal(started, 4); assert.equal(ended, 4);
  let told = false; await assert.rejects(boxes.install(at(), { id: "a", to: "d" }, (s) => new Promise((_, reject) => s.addEventListener("abort", () => { told = true; reject(s.reason); })))); assert.ok(told); assert.equal(started, 4);
});

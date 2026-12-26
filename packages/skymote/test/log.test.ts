import assert from "node:assert/strict"; import { test } from "node:test";
import { contain, describe, guard, loggable } from "../src/log.ts";

const SECRET = "PRIVATE_MARK";
test("an error is logged with its kind and place, and never with its text", () => {
  const plain = describe(new TypeError(SECRET)); assert.match(plain, /^TypeError\n\s+at .*log\.test\.ts:\d+:\d+/); assert.ok(!plain.includes(SECRET));
  const frames = describe(new Error(`x\n    at ${SECRET} (a.js:1:2)\n    at ${SECRET}.js:3:4`)); assert.ok(!frames.includes(SECRET)); assert.match(frames, /log\.test/);
  const changed = new Error(`first ${SECRET}`); assert.ok(changed.stack!.includes(SECRET)); changed.message = "second"; assert.equal(describe(changed), "Error");
  const named = new Error(SECRET, { cause: new Error(SECRET) }); named.name = `${SECRET}: a b`; assert.match(describe(named), /^Error\n/); assert.ok(!describe(named).includes(SECRET));
  assert.match(describe(Object.assign(new Error(SECRET), { status: 503, code: SECRET, retryable: true, remote: true })), /^Error \(remote, retryable, status 503\)\n/);
});
test("the console takes the program's own text, numbers, and nothing else", () => {
  assert.deepEqual(["what", SECRET, 3, true, null, { a: SECRET }, [SECRET]].map(loggable), ["what", `[text, ${SECRET.length}]`, 3, true, null, "[object]", "[object]"]);
  const lines: unknown[][] = [], write = (...a: unknown[]) => { lines.push(a); }, target = { debug: write, error: write, info: write, log: write, trace: write, warn: write };
  guard(target); target.error("failed", new Error(SECRET), SECRET); target.warn("n", 1);
  assert.equal(lines.length, 2); assert.ok(!JSON.stringify(lines).includes(SECRET)); assert.equal(lines[0]![0], "failed");
});
test("no error leaves an object with its text, and it is logged once", async (t) => {
  const logged: unknown[][] = []; t.mock.method(console, "error", (...a: unknown[]) => { logged.push(a); });
  class Thing {
    #n = 1; get value() { return this.#n; }
    ok(a: number) { return a + this.#n; }
    sync() { throw Object.assign(new Error(SECRET), { retryable: true, remote: true }); }
    async late() { throw new Error(SECRET); }
    async outer() { await this.late(); }
    odd() { throw SECRET; }
  }
  contain(Thing); class Sub extends Thing {} const thing = new Sub();
  assert.equal(thing.ok(1), 2); assert.equal(thing.value, 1);
  assert.throws(() => thing.sync(), (e: any) => e.message === "Skymote failed" && e.retryable === true && !("remote" in e) && !e.stack.includes(SECRET)); assert.throws(() => thing.odd(), /^Error: Skymote failed/);
  logged.length = 0; await assert.rejects(thing.outer(), /Skymote failed/); assert.deepEqual(logged.map((l) => l[0]), ["late"]);
});

import assert from "node:assert/strict";
import test from "node:test";
import { partsFor, tell, type PartSession } from "../src/part.ts";

test("a part is made once for a session, and one that fails does not keep the others from hearing of a run", (t) => {
  const errors = t.mock.method(console, "error", () => {}), heard: string[] = [], session = { user: "me" } as PartSession;
  const parts = partsFor([
    { name: "plain" },
    { name: "broken", onRun() { throw new Error("no"); } },
    ({ user }) => ({ name: "made", onRun: () => { heard.push(`run ${user}`); }, onIdle: () => { heard.push("idle"); } }),
  ], session);
  assert.deepEqual(parts.map((p) => p.name), ["plain", "broken", "made"]);
  tell(parts, "onRun"); tell(parts, "onIdle");
  assert.deepEqual(heard, ["run me", "idle"]);
  assert.equal(errors.mock.callCount(), 1);
});

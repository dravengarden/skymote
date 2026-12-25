import assert from "node:assert/strict"; import { test } from "node:test";
import { memoryStore, scans } from "../../sandbox/test/sqlite.ts"; import { newToken } from "../src/apply/enroll.ts"; import { Machines, MACHINES_SQL, TOKEN } from "../src/machines.ts"; import { DAY_MS } from "../src/sessions.ts";

const setup = () => { const store = memoryStore(), clock = { now: Date.UTC(2026, 0, 1) }; return { store, clock, all: new Machines(store, () => clock.now) }; };
const on = (name: string, hash: string, user = "ann") => ({ user, name, hash, until: 0 });
test("no statement scans or sorts a table", () => { const { store } = setup(); for (const q of Object.values(MACHINES_SQL)) assert.deepEqual(scans(store.db, q), [], q); });
test("a token works for its machine until it ends or is revoked", () => {
  const { all, clock } = setup(); assert.equal(all.add("1", on("hawk", "h1"), 90)!.expiresAt, clock.now + 90 * DAY_MS);
  assert.equal(all.check("1", "h1")!.name, "hawk"); assert.equal(all.check("1", "h2"), undefined); assert.equal(all.check("2", "h1"), undefined);
  clock.now += 90 * DAY_MS - 1; assert.ok(all.still("1")); clock.now += 1; assert.equal(all.still("1"), undefined); assert.equal(all.check("1", "h1"), undefined);
  all.add("2", on("falcon", "h2"), 90); assert.equal(all.revoke("bob", "falcon"), false); assert.equal(all.revoke("ann", "falcon"), true); assert.equal(all.revoke("ann", "falcon"), false); assert.equal(all.check("2", "h2"), undefined);
});
test("an enrollment counts once: repeated it finds the same machine, after a revocation none", () => {
  const { all, clock } = setup(), first = all.add("1", on("hawk", "h1"), 90); clock.now += 5; assert.deepEqual(all.add("1", on("hawk", "h1"), 90), first);
  assert.equal(all.add("1", on("hawk", "other"), 90), undefined); all.revoke("ann", "hawk"); assert.equal(all.add("1", on("hawk", "h1"), 90), undefined);
});
test("a name belongs to one machine per user, and a new one takes it over", () => {
  const { all } = setup(); all.add("1", on("hawk", "h1"), 90); all.add("2", on("hawk", "h2"), 90); all.add("3", on("hawk", "h3", "bob"), 90); all.add("4", on("air", "h4"), 90);
  assert.equal(all.still("1"), undefined); assert.ok(all.still("3")); assert.deepEqual(all.list("ann").map((m) => [m.id, m.name]), [["4", "air"], ["2", "hawk"]]);
});
test("the last use is written once an hour, and old rows go", () => {
  const { all, clock, store } = setup(), t = clock.now; all.add("1", on("hawk", "h1"), 1); clock.now += 3_599_999; assert.equal(all.still("1")!.usedAt, t); clock.now += 1; assert.equal(all.still("1")!.usedAt, clock.now);
  clock.now += 32 * DAY_MS; all.add("2", on("air", "h2"), 1); assert.equal(store.sql.exec("SELECT id FROM machines").toArray().length, 1);
});
test("tokens have their form and are all different", () => { const made = Array.from({ length: 200 }, () => newToken()); for (const { id, token } of made) assert.equal(token.match(TOKEN)?.[1], id); assert.equal(new Set(made.map((m) => m.token)).size, 200); });

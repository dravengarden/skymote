import assert from "node:assert/strict"; import { test } from "node:test";
import { memoryStore, scans } from "../../sandbox/test/sqlite.ts"; import { DAY_MS, keepMs, DIRECTORY_SQL, SessionList } from "../src/sessions.ts";

const setup = (limits = {}) => { const store = memoryStore(), clock = { now: Date.UTC(2026, 0, 1) }; return { store, clock, list: new SessionList(store, { limits, now: () => clock.now }) }; };
test("no statement scans or sorts a table", () => { const { store } = setup(); for (const q of Object.values(DIRECTORY_SQL)) assert.deepEqual(scans(store.db, q), [], q); });
test("pages are newest first and complete, also with equal times", () => {
  const { list, clock } = setup({ page: 3 }); const ids: string[] = []; for (let i = 0; i < 10; i++) { if (i % 4 === 0) clock.now++; ids.push(list.create(`s${i}`).id); }
  const seen: string[] = []; let next: string | undefined; do { const p = list.page(next); seen.push(...p.sessions.map((s) => s.id)); next = p.next; } while (next);
  assert.equal(seen.length, 10); assert.deepEqual(new Set(seen), new Set(ids)); assert.equal(list.page().sessions[0]!.updatedAt, clock.now); assert.throws(() => list.page("x' OR 1"), /Unknown page/);
});
test("allowance is the smaller rest of session and day, and a day later the day is full again", () => {
  const { list, clock } = setup({ sessionActiveMs: 100, dayActiveMs: 150 }); const a = list.create("a").id, b = list.create("b").id, c = list.create("c").id;
  list.used(a, 90, 5); assert.equal(list.allowance(a), 10); assert.equal(list.allowance(b), 60); list.used(b, 90, 5); assert.equal(list.allowance(c), 0); clock.now += DAY_MS; assert.equal(list.allowance(c), 100); assert.equal(list.allowance(a), 10); assert.equal(list.get(a)!.bytes, 5);
});
test("a session expires 30 days after its last use, a pinned one does not", () => {
  const { list, clock } = setup(); const a = list.create("a").id, b = list.create("b").id; list.pin(b, true); clock.now += 10 * DAY_MS; list.used(a, 1, 1); clock.now += 20 * DAY_MS;
  assert.deepEqual(list.expire(a), { at: clock.now + 10 * DAY_MS }); clock.now += 10 * DAY_MS; assert.equal(list.expire(a), "gone"); assert.notEqual(list.expire(b), "gone");
  assert.equal(list.get(a), undefined); assert.equal(list.allowance(a), 0); assert.deepEqual(list.deleting(), [a]); assert.equal(list.page().sessions.length, 1); list.removed(b); list.removed(a); assert.deepEqual(list.deleting(), []); assert.ok(list.get(b));
});
test("without a valid setting sessions are kept for 30 days", () => { for (const wrong of [undefined, 0, -1, 1.5, NaN, "1"]) assert.equal(keepMs(wrong), 30 * DAY_MS); assert.equal(keepMs(1), DAY_MS); });
test("days older than a year are dropped", () => { const { list, clock, store } = setup(); const a = list.create("a").id; list.used(a, 1, 1); clock.now += 400 * DAY_MS; list.used(a, 1, 1); assert.equal(store.sql.exec("SELECT * FROM days").toArray().length, 1); });

import assert from "node:assert/strict"; import { test } from "node:test";
import type { SessionUpdate, StateUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import { Subscribers } from "../src/acp/subscribers.ts"; import { type Source } from "../src/acp/updates.ts";

const PAGE = 5, WINDOW = 4;
/** A conversation in memory, with Pi's window over it. */
class Conversation implements Source {
  entries: EntryRecord[] = []; live: unknown; state: { version: number; update: StateUpdate } = { version: 1, update: { state: "idle" } }; running = true;
  add(role: "user" | "assistant" | "toolResult", text: string, more: object = {}, task?: number) { const id = (this.entries.length + 1) * 3; this.entries.push({ id, conversationId: 1, kind: "x", ...(task ? { byTaskId: task } : {}), model: [{ role, content: [{ type: "text", text }], ...more }] } as never); }
  type(task: number, text: string) { this.live = { run: { taskId: task }, generation: { message: { content: [{ type: "text", text }] } } }; }
  becomes(update: StateUpdate) { this.state = { version: this.state.version + 1, update }; }
  async page(after: number) { const records = this.entries.filter((e) => Number(e.id) > after).slice(0, PAGE); return { records, more: records.length === PAGE }; }
  get view() { if (!this.running) return undefined; const entries = this.entries.slice(-WINDOW), before = this.entries.at(-WINDOW - 1)?.id; return { entries, docs: { "pi.live": this.live ?? {} }, ...(before ? { before } : {}) } as unknown as ConversationView; }
}
function setup(deliver?: (updates: SessionUpdate[]) => Promise<boolean>) {
  const kv = new Map<string, unknown>(), store = { get: (k: string) => kv.get(k) as never, put: (k: string, v: unknown) => void kv.set(k, v), delete: (k: string) => kv.delete(k) };
  const conversation = new Conversation(), got: SessionUpdate[] = [], dropped: string[] = [], line = { deliver: async (_: string, u: SessionUpdate[]) => { if (deliver && !(await deliver(u))) return false; got.push(...u); return true; }, drop: async (c: string) => { dropped.push(c); } };
  return { conversation, got, dropped, kv, store, line, subscribers: new Subscribers(conversation, line, store, { deliverMs: 1000, retryMs: [1, 1] }) };
}
const texts = (got: SessionUpdate[]) => { const all = new Map<string, string>(); for (const u of got as any[]) { if (u.sessionUpdate === "agent_message_chunk") all.set(u.messageId, all.get(u.messageId)! + u.content.text); else if (u.messageId) all.set(u.messageId, u.content[0].text); } return [...all.values()]; };
const kinds = (got: SessionUpdate[]) => got.map((u) => u.sessionUpdate);

for (const n of [0, 1, PAGE - 1, PAGE, PAGE + 1, 3 * PAGE]) test(`a replay of ${n} entries is complete, in order, and then goes on`, async () => {
  const { conversation, got, subscribers } = setup(), all = Array.from({ length: n }, (_, i) => String(i)); for (const t of all) conversation.add("user", t);
  assert.ok(await subscribers.add("a", 0, true)); assert.deepEqual(texts(got), all); assert.deepEqual(kinds(got).slice(n), ["replay_complete", "state_update"]);
  conversation.add("user", "new"); await subscribers.settled(); assert.deepEqual(texts(got), [...all, "new"]);
});
test("an answer grows in place, also over a repeated attempt", async () => {
  const { conversation, got, subscribers } = setup(); await subscribers.add("a", 0, false);
  for (const t of ["He", "Hello", "Hello w", "Other"]) { conversation.type(7, t); await subscribers.settled(); }
  conversation.live = {}; conversation.add("assistant", "Other end", { stopReason: "stop" }, 7); await subscribers.settled();
  assert.deepEqual(kinds(got), ["state_update", "agent_message", "agent_message_chunk", "agent_message_chunk", "agent_message", "agent_message"]); assert.deepEqual(texts(got), ["Other end"]);
});
test("a slow client skips what is outdated and misses no entry, even beyond the window", async () => {
  let open = Promise.resolve(); const { conversation, got, subscribers } = setup(async () => { await open; return true; }); await subscribers.add("a", 0, false);
  const gate = Promise.withResolvers<void>(); open = gate.promise; conversation.add("user", "first"); subscribers.wake(); await new Promise((r) => setTimeout(r, 5));
  for (let i = 0; i < 3 * WINDOW; i++) { conversation.add("user", String(i)); conversation.type(1, "x".repeat(i + 1)); subscribers.wake(); }
  gate.resolve(); await subscribers.settled(); assert.deepEqual(texts(got), ["first", ...Array.from({ length: 3 * WINDOW }, (_, i) => String(i)), "x".repeat(3 * WINDOW)]); assert.equal(kinds(got).filter((k) => k.startsWith("agent")).length, 1);
});
test("a delivery that fails is repeated, and one that arrived twice does no harm", async () => {
  let fail = 0; const twice: SessionUpdate[] = []; const { conversation, got, dropped, subscribers } = setup(async (u) => { twice.push(...u); if (fail-- > 0) throw new Error("reset"); return true; }); await subscribers.add("a", 0, false);
  conversation.type(1, "one"); await subscribers.settled(); fail = 2; conversation.type(1, "one two"); await subscribers.settled(); conversation.type(1, "one two three"); await subscribers.settled();
  assert.deepEqual(texts(got), ["one two three"]); assert.deepEqual(texts(twice), ["one two three"]);
  fail = 99; conversation.type(1, "x"); subscribers.wake(); await new Promise((r) => setTimeout(r, 30)); assert.deepEqual(subscribers.names, []); assert.deepEqual(dropped, ["a"]);
});
test("a client that is gone is forgotten; others are remembered over a restart and told again what they may have missed", async () => {
  const { conversation, got, kv, store, line, subscribers } = setup(); await subscribers.add("a", 0, false); conversation.add("user", "known"); conversation.add("user", "maybe"); await subscribers.settled(); got.length = 0;
  const after = new Subscribers(conversation, line, store); after.restore(3); after.wake(); await after.settled(); assert.deepEqual(texts(got), ["maybe"]);
  const gone = new Subscribers(conversation, { deliver: async () => false, drop: async () => {} }, store); gone.restore(0); await gone.settled(); assert.equal(kv.size, 0);
});
test("a call without a result ends with the work, but not before", async () => {
  const { conversation, got, subscribers } = setup(); conversation.running = false; conversation.becomes({ state: "running" });
  conversation.add("assistant", "", { stopReason: "toolUse", content: [{ type: "toolCall", id: "c", name: "codemode", arguments: { code: "// Count\nreturn 1" } }] }, 5);
  await subscribers.add("a", 0, true); const calls = () => (got as any[]).filter((u) => u.toolCallId).map((u) => [u.toolCallId, u.title, u.status]); assert.deepEqual(calls(), [["t5/c", "Count", "in_progress"]]);
  conversation.becomes({ state: "idle" }); await subscribers.settled(); assert.deepEqual(calls().at(-1), ["t5/c", undefined, "cancelled"]); assert.equal(kinds(got).at(-1), "state_update");
});
test("a replay that fails is not taken for a complete one", async () => {
  const { conversation, dropped, subscribers } = setup(async () => { throw new Error("gone"); }); conversation.add("user", "x");
  await assert.rejects(subscribers.add("a", 0, true)); assert.deepEqual(subscribers.names, []); assert.deepEqual(dropped, ["a"]);
});
test("long entries are delivered in pieces", async () => {
  const sizes: number[] = [], { conversation, got, subscribers } = setup(async (u) => { sizes.push(u.length); return true; }); for (let i = 0; i < 4; i++) conversation.add("user", "x".repeat(200_000));
  assert.ok(await subscribers.add("a", 0, true)); assert.deepEqual(sizes, [2, 2, 2]); assert.equal(got.length, 6);
});
test("after a restart the end of a run is told from the entries, also beyond the window", async () => {
  const { conversation, got, store, line } = setup(); store.put("subscribers", ["a"]); conversation.running = false; for (let i = 0; i < 2 * PAGE; i++) conversation.add("user", String(i));
  const after = new Subscribers(conversation, line, store); after.restore(3); await after.settled(); assert.deepEqual(texts(got), Array.from({ length: 2 * PAGE - 1 }, (_, i) => String(i + 1))); assert.equal(kinds(got).at(-1), "state_update");
});
test("a call of stopped work ends before the next prompt, also in a replay while other work runs", async () => {
  const { conversation, got, subscribers } = setup(); conversation.running = false; conversation.becomes({ state: "running" }); const call = (task: number) => conversation.add("assistant", "", { stopReason: "toolUse", content: [{ type: "toolCall", id: "c", name: "codemode", arguments: { code: "return 1" } }] }, task);
  call(5); conversation.add("user", "next"); call(6); await subscribers.add("a", 0, true);
  assert.deepEqual((got as any[]).filter((u) => u.toolCallId).map((u) => [u.toolCallId, u.status]), [["t5/c", "in_progress"], ["t5/c", "cancelled"], ["t6/c", "in_progress"]]);
});

import assert from "node:assert/strict"; import { test } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai"; import type { Provider } from "@earendil-works/pi-ai/models"; import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry"; import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { memoryStore, scans } from "../../sandbox/test/sqlite.ts"; import { BUDGET_SQL, checkBudgets, checkPrice, HOUR_MS, Spending } from "../src/budget.ts"; import { costOf, finalCost, MAX_OUTPUT_TOKENS, metered, mostOf, type Ledger } from "../src/meter.ts";

const PRICE = { input: 0.3, cached: 0.006, output: 1.2 }, USD = 1e6;
const setup = (budgets: unknown = [{ window: "24h", usd: 1 }, { window: "30d", usd: 3 }]) => { const store = memoryStore(), clock = { now: Date.UTC(2026, 0, 1, 10, 30) }; return { store, clock, s: new Spending(store, () => budgets, () => clock.now) }; };
const ok = (r: ReturnType<Spending["reserve"]>) => { assert.ok("hour" in r, JSON.stringify(r)); return r.hour; };

test("no statement scans or sorts a table", () => { const { store } = setup(); for (const q of Object.values(BUDGET_SQL)) assert.deepEqual(scans(store.db, q), [], q); });
test("the window slides: room comes back when the hour has left it, never early", () => {
  const { s, clock } = setup(); ok(s.reserve(0.6 * USD)); clock.now += 5 * HOUR_MS; ok(s.reserve(0.4 * USD));
  assert.match(s.refusal(1)!.refused, /\$1\.00 of \$1\.00 for 24h .* from 2026-01-02 11:00 UTC/);
  clock.now = Date.UTC(2026, 0, 2, 10, 59); assert.ok(s.refusal(1)); clock.now = Date.UTC(2026, 0, 2, 11, 0); assert.equal(s.refusal(0.6 * USD), undefined); assert.match(s.refusal(0.7 * USD)!.refused, /from 2026-01-02 16:00 UTC/);
});
test("no stretch of 24 hours ever exceeds the budget", () => {
  const { s, clock } = setup([{ window: "24h", usd: 1 }]); const spent: { at: number; micros: number }[] = []; let seed = 7; const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < 3000; i++) { clock.now += random() * 20 * 60_000; const micros = Math.floor(random() * 90_000); if ("hour" in s.reserve(micros)) spent.push({ at: clock.now, micros }); }
  assert.ok(spent.length > 500 && spent.length < 3000); for (const { at } of spent) assert.ok(spent.filter((x) => x.at <= at && x.at > at - 24 * HOUR_MS).reduce((n, x) => n + x.micros, 0) <= USD);
});
test("all budgets apply, and one that is too small says so", () => {
  const { s, clock } = setup(); for (let i = 0; i < 3; i++) { ok(s.reserve(USD)); clock.now += 25 * HOUR_MS; } assert.match(s.refusal(1)!.refused, /for 30d/); assert.deepEqual(s.use().map((u) => u.used), [0, 3]); assert.match(s.refusal(5 * USD)!.refused, /too small/);
});
test("a settled reservation counts what was used, an unsettled one all of it", () => {
  const { s, clock } = setup(); const hour = ok(s.reserve(900_000)); assert.ok("refused" in s.reserve(200_000)); clock.now += HOUR_MS; s.settle(hour, 900_000, 100_000); ok(s.reserve(200_000)); assert.equal(s.use()[0]!.used, 0.3);
  s.settle(hour - 5000, 5, 1); assert.equal(s.use()[0]!.used, 0.3);
});
test("wrong settings throw", () => {
  for (const b of [undefined, [], "x", [null], [{ window: "1w", usd: 1 }], [{ window: "0d", usd: 1 }], [{ window: "999d", usd: 1 }], [{ window: "1d" }], [{ window: "1d", usd: "5" }], [{ window: "1d", usd: NaN }], [{ window: "1d", usd: -1 }]]) { assert.throws(() => checkBudgets(b), JSON.stringify(b)); assert.throws(() => setup(b ?? null).s.reserve(1)); }
  for (const p of [undefined, {}, { ...PRICE, output: -1 }, { ...PRICE, input: "1" }]) assert.throws(() => checkPrice(p)); assert.throws(() => setup().s.reserve(NaN));
});

const usage = (input: number, cacheRead: number, output: number) => ({ input, cacheRead, output, cacheWrite: 0, totalTokens: input + cacheRead + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const message = (over: Partial<AssistantMessage> = {}): AssistantMessage => ({ role: "assistant", content: [], api: "a", provider: "p", model: "m", stopReason: "stop", timestamp: 0, usage: usage(1000, 5000, 100), ...over });
const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as never, model = { id: "m", provider: "p", api: "a" } as never;
async function request(final: AssistantMessage | "throws" | "ends", reservation: Awaited<ReturnType<Ledger["reserve"]>> | Error = { hour: 1 }, options = {}) {
  const log: unknown[] = []; let sent: { maxTokens?: number } | undefined;
  const streamSimple = (_m: unknown, _c: unknown, o: typeof sent) => { sent = o; if (final === "throws") throw new Error("boom"); const out = createAssistantMessageEventStream(); if (final === "ends") out.end(); else if (final.stopReason === "error") out.push({ type: "error", reason: "error", error: final }); else out.push({ type: "done", reason: "stop", message: final }); return out; };
  const p = metered({ id: "p", name: "p", auth: {}, getModels: () => [], stream: streamSimple, streamSimple, generateImages: async () => assert.fail(), classify: async () => assert.fail() } as unknown as Provider, () => PRICE,
    { reserve: async (n) => { log.push(["reserve", n]); if (reservation instanceof Error) throw reservation; return reservation; }, settle: async (...a) => { log.push(["settle", ...a]); } });
  assert.equal(p.generateImages, undefined); assert.equal(p.classify, undefined);
  return { result: await p.streamSimple(model, context, options).result(), log, sent };
}
const most = mostOf(PRICE, context);
test("cost by kind of token, and an upper bound before", () => { assert.equal(costOf(PRICE, usage(1e6, 0, 0)), 300_000); assert.equal(costOf(PRICE, usage(0, 1e6, 0)), 6000); assert.equal(costOf(PRICE, usage(0, 0, 1e6)), 1_200_000); assert.ok(most > MAX_OUTPUT_TOKENS * 1.2); });
test("a request is reserved, limited and settled", async () => {
  const { log, sent } = await request(message()); assert.deepEqual(log, [["reserve", most], ["settle", 1, most, 450]]); assert.equal(sent!.maxTokens, MAX_OUTPUT_TOKENS);
  assert.equal((await request(message(), undefined, { maxTokens: 5 })).sent!.maxTokens, 5); assert.equal((await request(message(), undefined, { maxTokens: 1e9 })).sent!.maxTokens, MAX_OUTPUT_TOKENS);
});
test("nothing is sent without a reservation; only a failed check is retried", async () => {
  const { s } = setup([{ window: "7d", usd: 0 }]), refused = s.reserve(500 * USD); const no = await request(message(), refused); assert.equal(no.sent, undefined); assert.equal(no.log.length, 1); assert.match(no.result.errorMessage!, /Out of budget/); assert.equal(isRetryableAssistantError(no.result), false); assert.equal(isContextOverflow(no.result), false);
  const broken = await request(message(), new Error("object was reset")); assert.equal(broken.sent, undefined); assert.equal(isRetryableAssistantError(broken.result), true);
  assert.equal((await request(message(), undefined, { signal: AbortSignal.abort() })).sent, undefined);
});
test("a rejected request is free, an unclear one keeps its reservation", async () => {
  const failed = (status?: number) => message({ stopReason: "error", errorMessage: "x", usage: usage(0, 0, 0), ...(status ? { diagnostics: [{ type: "cloudflare-error", timestamp: 0, details: { status } }] } : {}) });
  assert.equal(finalCost(PRICE, failed(429)), 0); for (const m of [failed(), failed(502), message({ usage: usage(0, 0, 0) })]) assert.equal(finalCost(PRICE, m), undefined);
  assert.deepEqual((await request(failed(429))).log[1], ["settle", 1, most, 0]); for (const f of [failed(), "throws", "ends"] as const) { const r = await request(f); assert.equal(r.log.length, 1); assert.equal(r.result.stopReason, "error"); }
});
test("the allowance of a host's session: the highest rev counts, nothing is added up, and what runs counts", () => {
  const { s } = setup(), a = "matrix~ann~one", b = "matrix~ann~two"; assert.deepEqual([(s.reserve(1, a) as any).budget], ["session"]);
  s.allow(a, 5, 100); assert.deepEqual(s.allow(a, 4, 900), { rev: 5, spend: 100, used: 0, reserved: 0 }); assert.equal(s.allow(a, 5, 900).spend, 100); s.allow(b, 1, 1000);
  const hour = ok(s.reserve(60, a)); assert.deepEqual(s.figures(a), { rev: 5, spend: 100, used: 0, reserved: 60 }); assert.equal((s.reserve(41, a) as any).budget, "session"); ok(s.reserve(41, b)); ok(s.reserve(40, a));
  assert.deepEqual(s.settle(hour, 60, 75, a), { rev: 5, spend: 100, used: 75, reserved: 40 }); assert.ok("refused" in s.reserve(0, a), "it cost more than was reserved"); assert.equal(s.allow(a, 6, 200).used, 75); ok(s.reserve(85, a)); assert.ok("refused" in s.reserve(1, a));
  s.allow(b, 2, 1e9); assert.equal((s.reserve(2 * USD, b) as any).budget, "deployment"); assert.equal(s.figures(b)!.reserved, 41); ok(s.reserve(5)); assert.equal(s.figures("matrix~ann~x"), undefined);
});
test("another object takes over what was counted", () => { const { s } = setup(); s.reserve(500_000); const next = setup().s; next.take(s.spent()); assert.equal(next.use()[0]!.used, 0.5); });
test("a reservation that arrives after its request was cancelled is given back", async () => {
  const late = Promise.withResolvers<{ hour: number }>(), log: unknown[] = [], abort = new AbortController(), never = () => assert.fail("it was sent");
  const p = metered({ id: "p", name: "p", auth: {}, getModels: () => [], stream: never, streamSimple: never } as unknown as Provider, () => PRICE, { reserve: () => late.promise, settle: async (...a) => { log.push(a); } });
  const result = p.streamSimple(model, context, { signal: abort.signal }).result(); await new Promise((r) => setTimeout(r, 5)); abort.abort(); assert.equal((await result).stopReason, "aborted"); assert.deepEqual(log, []);
  late.resolve({ hour: 7 }); await new Promise((r) => setTimeout(r, 5)); assert.deepEqual(log, [[7, most, 0]]);
});

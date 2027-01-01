import type { Store } from "@skymote/sandbox";
import { isHosted } from "./host.ts";

export const HOUR_MS = 3_600_000;
const KEEP_HOURS = 365 * 24;
/** At most `usd` in any stretch of `window` ("24h", "7d"). */
export type Budget = { readonly window: string; readonly usd: number };
/** Dollars per million tokens. */
export type Price = { readonly input: number; readonly cached: number; readonly output: number; /** For input that is written to the cache. Without it, as `input`. */ readonly cacheWrite?: number };
export type Use = { readonly window: string; readonly usd: number; readonly used: number };
/** `hour` says where the reservation is recorded, for `settle`. */
export type Reservation = { readonly hour: number; readonly figures?: Figures } | Refused;
/** Whose limit is reached: that of a host's session, which the host can raise, or that of the whole deployment. */
export type Refused = { readonly refused: string; readonly budget: "session" | "deployment" };
/** The same for clients of ACP. */
export const budgetMeta = (scope: Refused["budget"]) => ({ "skymote/budget": { scope } });
/** One session of a host, in millionths of a dollar. `reserved` is for requests that run, or whose cost never became known. It counts like `used`. */
export type Figures = { readonly rev: number; readonly spend: number; readonly used: number; readonly reserved: number };

/** Every statement on spending. A test checks that none of them scans a table. */
export const BUDGET_SQL = {
  since: "SELECT hour, micros FROM spend WHERE hour >= ? ORDER BY hour",
  add: "INSERT INTO spend (hour, micros) VALUES (?, ?) ON CONFLICT (hour) DO UPDATE SET micros = micros + excluded.micros",
  settle: "UPDATE spend SET micros = max(0, micros + ?) WHERE hour = ?",
  drop: "DELETE FROM spend WHERE hour < ?",
  figures: "SELECT rev, spend, used, reserved FROM allowances WHERE scope = ?",
  allow: "INSERT INTO allowances (scope, rev, spend) VALUES (?, ?, ?) ON CONFLICT (scope) DO UPDATE SET rev = excluded.rev, spend = excluded.spend WHERE excluded.rev > rev",
  hold: "UPDATE allowances SET reserved = reserved + ? WHERE scope = ?",
  release: "UPDATE allowances SET reserved = max(0, reserved - ?), used = used + ? WHERE scope = ?",
} as const;
export const BUDGET_SCHEMA = `CREATE TABLE IF NOT EXISTS spend (hour INTEGER PRIMARY KEY, micros INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS allowances (scope TEXT PRIMARY KEY, rev INTEGER NOT NULL, spend INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;`;

/** Wrong settings throw, and then no model request is sent: a typing error must not remove the limit. */
export function checkBudgets(value: unknown): (Budget & { hours: number })[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("BUDGETS needs at least one budget");
  return value.map((b: Partial<Budget> | null) => {
    const [, n, unit] = String(b?.window).match(/^([1-9]\d{0,3})([hd])$/) ?? [], hours = Number(n) * (unit === "d" ? 24 : 1);
    if (!(hours <= KEEP_HOURS) || typeof b?.usd !== "number" || !(b.usd >= 0 && b.usd < 1e6)) throw new Error(`Not a budget: ${JSON.stringify(b)}`);
    return { window: b.window!, usd: b.usd, hours };
  });
}
export function checkPrice(value: unknown): Price {
  const p = value as Price | undefined;
  if (![p?.input, p?.cached, p?.output, p?.cacheWrite ?? 0].every((n) => typeof n === "number" && n >= 0 && n < 1e4)) throw new Error("PRICE needs input, cached and output in dollars per million tokens");
  return p!;
}

const dollars = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

/**
 * What all sessions spent on the model, in millionths of a dollar per hour. An hour counts until all of it has left
 * the window, so room comes back up to an hour late and never early. A session of a host also has an allowance: a total that only grows by the
 * word of the host.
 */
export class Spending {
  readonly #store: Store; readonly #budgets: () => unknown; readonly #now: () => number;
  constructor(store: Store, budgets: () => unknown, now: () => number = Date.now) {
    this.#store = store; this.#budgets = budgets; this.#now = now;
    store.sql.exec(BUDGET_SCHEMA);
  }
  /** Why `micros` more would be too much, if so. `scope` is who asks; see `scopeOf`. */
  refusal(micros: number, scope = ""): Refused | undefined {
    if (isHosted(scope)) {
      const f = this.figures(scope);
      if (!f) return { refused: "Out of budget: nothing was allowed for this session.", budget: "session" };
      if (f.used + f.reserved + micros > f.spend) return { refused: `Out of budget: ${dollars(f.used + f.reserved)} of ${dollars(f.spend)} for this session are used, and the next model request could need ${dollars(micros)}.`, budget: "session" };
    }
    const now = this.#hour(), budgets = checkBudgets(this.#budgets()), rows = this.#since(now - Math.max(...budgets.map((b) => b.hours)));
    let worst: { text: string; free: number } | undefined;
    for (const { window, usd, hours } of budgets) {
      const inside = rows.filter((r) => r.hour >= now - hours), used = inside.reduce((n, r) => n + r.micros, 0);
      let over = used + micros - usd * 1e6, free = over > 0 ? Infinity : 0;
      for (const r of inside) { if (over <= 0) break; over -= r.micros; if (over <= 0) free = r.hour + hours + 1; }
      if (free > (worst?.free ?? 0)) worst = { free, text: `Out of budget: ${dollars(used)} of ${dollars(usd * 1e6)} for ${window} are used, and the next model request could need ${dollars(micros)}. ` +
        (free === Infinity ? "The budget is too small for it." : `There is room again from ${new Date(free * HOUR_MS).toISOString().slice(0, 16).replace("T", " ")} UTC.`) };
    }
    return worst && { refused: worst.text, budget: "deployment" };
  }
  /** Count `micros` as spent before a request is sent. Whatever happens to the request, they stay unless it is settled. */
  reserve(micros: number, scope = ""): Reservation {
    if (!Number.isSafeInteger(micros) || micros < 0) throw new Error("Not an amount");
    return this.#store.transactionSync(() => {
      const refused = this.refusal(micros, scope), hour = this.#hour();
      if (refused) return refused;
      this.#rows(BUDGET_SQL.drop, hour - KEEP_HOURS - 1);
      this.#rows(BUDGET_SQL.add, hour, micros);
      if (!isHosted(scope)) return { hour };
      this.#rows(BUDGET_SQL.hold, micros, scope);
      return { hour, figures: this.figures(scope)! };
    });
  }
  /** Replace a reservation by what the request really cost. Call it once at most. */
  settle(hour: number, reserved: number, actual: number, scope = ""): Figures | undefined {
    return this.#store.transactionSync(() => {
      this.#rows(BUDGET_SQL.settle, actual - reserved, hour);
      if (!isHosted(scope)) return undefined;
      this.#rows(BUDGET_SQL.release, reserved, actual, scope);
      return this.figures(scope);
    });
  }
  /** The highest `rev` counts, so tokens can be repeated and come in any order. Nothing is added up, so nothing is allowed twice. */
  allow(scope: string, rev: number, spend: number): Figures { this.#rows(BUDGET_SQL.allow, scope, rev, spend); return this.figures(scope)!; }
  figures(scope: string): Figures | undefined { const row = this.#rows(BUDGET_SQL.figures, scope)[0]; return row && { ...row } as unknown as Figures; }
  /** All that was counted, and how another object takes it over. */
  spent(): { hour: number; micros: number }[] { return this.#since(0); }
  take(rows: readonly { hour: number; micros: number }[]) { for (const { hour, micros } of rows) this.#rows(BUDGET_SQL.add, hour, micros); }
  use(): Use[] {
    const now = this.#hour();
    return checkBudgets(this.#budgets()).map(({ window, usd, hours }) => ({ window, usd, used: this.#since(now - hours).reduce((n, r) => n + r.micros, 0) / 1e6 }));
  }
  #hour() { return Math.floor(this.#now() / HOUR_MS); }
  #since(hour: number) { return this.#rows(BUDGET_SQL.since, hour) as { hour: number; micros: number }[]; }
  #rows(query: string, ...args: (string | number)[]) { return this.#store.sql.exec(query, ...args).toArray(); }
}

import type { Store } from "@skymote/sandbox";

export const HOUR_MS = 3_600_000;
const KEEP_HOURS = 365 * 24;
/** At most `usd` in any stretch of `window` ("24h", "7d"). */
export type Budget = { readonly window: string; readonly usd: number };
/** Dollars per million tokens. */
export type Price = { readonly input: number; readonly cached: number; readonly output: number };
export type Use = { readonly window: string; readonly usd: number; readonly used: number };
/** `hour` says where the reservation is recorded, for `settle`. */
export type Reservation = { readonly hour: number } | { readonly refused: string };

/** Every statement on spending. A test checks that none of them scans a table. */
export const BUDGET_SQL = {
  since: "SELECT hour, micros FROM spend WHERE hour >= ? ORDER BY hour",
  add: "INSERT INTO spend (hour, micros) VALUES (?, ?) ON CONFLICT (hour) DO UPDATE SET micros = micros + excluded.micros",
  settle: "UPDATE spend SET micros = max(0, micros + ?) WHERE hour = ?",
  drop: "DELETE FROM spend WHERE hour < ?",
} as const;
export const BUDGET_SCHEMA = "CREATE TABLE IF NOT EXISTS spend (hour INTEGER PRIMARY KEY, micros INTEGER NOT NULL);";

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
  if (![p?.input, p?.cached, p?.output].every((n) => typeof n === "number" && n > 0 && n < 1e4)) throw new Error("PRICE needs input, cached and output in dollars per million tokens");
  return p!;
}

const dollars = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

/**
 * What a user's sessions spent on the model, in millionths of a dollar per hour. An hour counts until all of it has left
 * the window, so room comes back up to an hour late and never early.
 */
export class Spending {
  readonly #store: Store; readonly #budgets: () => unknown; readonly #now: () => number;
  constructor(store: Store, budgets: () => unknown, now: () => number = Date.now) {
    this.#store = store; this.#budgets = budgets; this.#now = now;
    store.sql.exec(BUDGET_SCHEMA);
  }
  /** Why `micros` more would be too much, if so. */
  refusal(micros: number): string | undefined {
    const now = this.#hour(), budgets = checkBudgets(this.#budgets()), rows = this.#since(now - Math.max(...budgets.map((b) => b.hours)));
    let worst: { text: string; free: number } | undefined;
    for (const { window, usd, hours } of budgets) {
      const inside = rows.filter((r) => r.hour >= now - hours), used = inside.reduce((n, r) => n + r.micros, 0);
      let over = used + micros - usd * 1e6, free = over > 0 ? Infinity : 0;
      for (const r of inside) { if (over <= 0) break; over -= r.micros; if (over <= 0) free = r.hour + hours + 1; }
      if (free > (worst?.free ?? 0)) worst = { free, text: `Out of budget: ${dollars(used)} of ${dollars(usd * 1e6)} for ${window} are used, and the next model request could need ${dollars(micros)}. ` +
        (free === Infinity ? "The budget is too small for it." : `There is room again from ${new Date(free * HOUR_MS).toISOString().slice(0, 16).replace("T", " ")} UTC.`) };
    }
    return worst?.text;
  }
  /** Count `micros` as spent before a request is sent. Whatever happens to the request, they stay unless it is settled. */
  reserve(micros: number): Reservation {
    if (!Number.isSafeInteger(micros) || micros < 0) throw new Error("Not an amount");
    return this.#store.transactionSync(() => {
      const refused = this.refusal(micros), hour = this.#hour();
      if (refused !== undefined) return { refused };
      this.#rows(BUDGET_SQL.drop, hour - KEEP_HOURS - 1);
      this.#rows(BUDGET_SQL.add, hour, micros);
      return { hour };
    });
  }
  /** Replace a reservation by what the request really cost. Call it once at most. */
  settle(hour: number, reserved: number, actual: number) { this.#rows(BUDGET_SQL.settle, actual - reserved, hour); }
  use(): Use[] {
    const now = this.#hour();
    return checkBudgets(this.#budgets()).map(({ window, usd, hours }) => ({ window, usd, used: this.#since(now - hours).reduce((n, r) => n + r.micros, 0) / 1e6 }));
  }
  #hour() { return Math.floor(this.#now() / HOUR_MS); }
  #since(hour: number) { return this.#rows(BUDGET_SQL.since, hour) as { hour: number; micros: number }[]; }
  #rows(query: string, ...args: number[]) { return this.#store.sql.exec(query, ...args).toArray(); }
}

import { DurableObject } from "cloudflare:workers";
import { Spending, type Figures, type Reservation, type Use } from "./budget.ts";
import type { Env } from "./env.ts";

/** What everybody's work costs. One object per deployment, so that all limits are checked in one transaction. */
export class Treasury extends DurableObject<Env> {
  #spending?: Spending;
  protected budgets(): unknown { return this.env.BUDGETS; }
  /** Until this object existed, the owner's directory counted. Without its figures the budgets would begin anew, so nothing works before they are here. */
  async #ready(): Promise<Spending> {
    const kv = this.ctx.storage.kv, spending = (this.#spending ??= new Spending(this.ctx.storage, () => this.budgets()));
    if (!kv.get("begun")) {
      const rows = await this.env.DIRECTORY.getByName(this.env.OWNER).spent();
      this.ctx.storage.transactionSync(() => { if (!kv.get("begun")) { spending.take(rows); kv.put("begun", true); } });
    }
    return spending;
  }
  async refusal(scope: string, micros: number) { return (await this.#ready()).refusal(micros, scope) ?? null; }
  async reserve(scope: string, micros: number): Promise<Reservation> { return (await this.#ready()).reserve(micros, scope); }
  async settle(scope: string, hour: number, reserved: number, actual: number): Promise<Figures | null> { return (await this.#ready()).settle(hour, reserved, actual, scope) ?? null; }
  /** Set what a session of a host may spend, unless something newer is known. Returns what counts now. */
  async allow(scope: string, rev: number, spend: number): Promise<Figures> { return (await this.#ready()).allow(scope, rev, spend); }
  async figures(scope: string): Promise<Figures | null> { return (await this.#ready()).figures(scope) ?? null; }
  async use(): Promise<Use[]> { return (await this.#ready()).use(); }
}
export const treasuryOf = (env: Env) => env.TREASURY.getByName("treasury");

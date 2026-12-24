import { DurableObject } from "cloudflare:workers";
import { withDeadline } from "@skymote/sandbox";
import { Spending } from "./budget.ts";
import type { Env } from "./env.ts";
import { DAY_MS, SessionList, type DirectoryLimits, type Expiry } from "./sessions.ts";

/** One object per user, named by the user. It alone deletes sessions, so a deletion can always be continued. */
export class Directory extends DurableObject<Env> {
  protected limits: Partial<DirectoryLimits> = {};
  #list?: SessionList;
  protected get list() { return (this.#list ??= new SessionList(this.ctx.storage, { limits: this.limits })); }

  #spending?: Spending;
  protected budgets(): unknown { return this.env.BUDGETS; }
  protected get spending() { return (this.#spending ??= new Spending(this.ctx.storage, () => this.budgets())); }

  create(title?: string) { return this.list.create(title); }
  begin(id: string, title: string) { return this.list.begin(id, title) ?? null; }
  get(id: string) { return this.list.get(id) ?? null; }
  page(after?: string) { return this.list.page(after); }
  rename(id: string, title: string) { this.list.rename(id, title); }
  pin(id: string, pinned: boolean) { this.list.pin(id, pinned); }
  allowance(id: string) { return this.list.allowance(id); }
  used(id: string, activeMs: number, bytes: number) { this.list.used(id, activeMs, bytes); return this.list.allowance(id); }

  // Money for the model, shared by all sessions of the user.
  overBudget(micros: number) { return this.spending.refusal(micros) ?? null; }
  reserve(micros: number) { return this.spending.reserve(micros); }
  settle(hour: number, reserved: number, actual: number) { this.spending.settle(hour, reserved, actual); }
  use() { return this.spending.use(); }

  /** Called by a session at its expiry time. The deletion itself runs from the alarm, not inside the session's call. */
  async expire(id: string): Promise<Expiry> {
    const expiry = this.list.expire(id);
    if (expiry === "gone") await this.ctx.storage.setAlarm(Date.now());
    return expiry;
  }
  /** After this returns the session is gone for its user, even if the clean-up below still has to be repeated. */
  async delete(id: string): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + 60_000); // first the alarm: a crash after the mark is then continued
    this.list.markDeleting(id);
    await this.erase(id).catch((error) => console.error("delete will be repeated", error));
  }
  override async alarm() {
    let failed = false, last = "";
    for (let ids; (ids = this.list.deleting(last)).length > 0; ) for (last of ids) await this.erase(last).catch((error) => { failed = true; console.error("delete will be repeated", error); });
    if (failed) await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
  }
  /** Can be repeated from any point. The row goes last. */
  protected async erase(id: string) {
    await withDeadline(120_000, undefined, "session", () => this.env.SESSION.getByName(`${this.ctx.id.name}/${id}`).erase());
    this.list.removed(id);
  }
}

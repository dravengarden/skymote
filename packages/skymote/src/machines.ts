import type { Store } from "@skymote/sandbox";
import { DAY_MS } from "./sessions.ts";

/** A machine that may use Skymote. Its token is known only as a digest. */
export type Machine = { id: string; user: string; name: string; createdAt: number; expiresAt: number; usedAt: number | null };
/** What is put in as the secret `ENROLL_<id>`, and with that the authority of the Cloudflare account. `until` is its own end. */
export type Enrollment = { user: string; name: string; hash: string; until: number };

export const MACHINE_NAME = /^[A-Za-z0-9][\w.-]{0,63}$/;
/** `skm_<id>_<secret>`. The id begins with the time in seconds, so that forgotten enrollments can be told apart. */
export const TOKEN = /^skm_([0-9a-f]{24})_([\w-]{43})$/;
export const ENROLL = "ENROLL_", ENROLL_MS = 10 * 60_000;

const HOUR_MS = 3_600_000;
const FIELDS = "id, user, name, hash, created_at, expires_at, used_at, revoked_at";
/** Every statement. A test checks that none of them scans a table. */
export const MACHINES_SQL = {
  get: `SELECT ${FIELDS} FROM machines WHERE id = ?`,
  list: `SELECT ${FIELDS} FROM machines WHERE user = ? AND revoked_at IS NULL ORDER BY name`,
  add: "INSERT INTO machines (id, user, name, hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  revoke: "UPDATE machines SET revoked_at = ? WHERE user = ? AND name = ? AND revoked_at IS NULL RETURNING id",
  used: "UPDATE machines SET used_at = ? WHERE id = ?",
  purge: "DELETE FROM machines WHERE expires_at < ?",
} as const;
export const MACHINES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS machines (
    id TEXT PRIMARY KEY, user TEXT NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER) WITHOUT ROWID;
  CREATE UNIQUE INDEX IF NOT EXISTS machines_name ON machines (user, name) WHERE revoked_at IS NULL;
  CREATE INDEX IF NOT EXISTS machines_end ON machines (expires_at);`;

/** The machines of a deployment. */
export class Machines {
  readonly #store: Store; readonly #now: () => number;
  constructor(store: Store, now: () => number = Date.now) { this.#store = store; this.#now = now; store.sql.exec(MACHINES_SCHEMA); }

  /**
   * Add a machine in place of the one that had its name. An id counts once: a repetition of the same request finds its machine,
   * and after a revocation there is nothing to find.
   */
  add(id: string, { user, name, hash }: Enrollment, days: number): Machine | undefined {
    return this.#store.transactionSync(() => {
      const now = this.#now(), known = this.#rows(MACHINES_SQL.get, id)[0];
      if (known) return known["hash"] === hash ? this.still(id) : undefined;
      this.#rows(MACHINES_SQL.purge, now - 30 * DAY_MS); // kept for a while, so that an id is not free again
      this.revoke(user, name);
      this.#rows(MACHINES_SQL.add, id, user, name, hash, now, now + days * DAY_MS);
      return this.still(id);
    });
  }
  /** The machine with this token. Comparing digests tells nothing about the token, however long it takes. */
  check(id: string, hash: string): Machine | undefined { return this.#rows(MACHINES_SQL.get, id)[0]?.["hash"] === hash ? this.still(id) : undefined; }
  /** The machine, unless its token has ended or was revoked. */
  still(id: string): Machine | undefined {
    const row = this.#rows(MACHINES_SQL.get, id)[0], now = this.#now();
    if (!row || row["revoked_at"] !== null || (row["expires_at"] as number) <= now) return undefined;
    if (now - ((row["used_at"] as number | null) ?? 0) >= HOUR_MS) { this.#rows(MACHINES_SQL.used, now, id); row["used_at"] = now; }
    return machine(row);
  }
  list(user: string): Machine[] { return this.#rows(MACHINES_SQL.list, user).map(machine); }
  /** `false` if there is no such machine. */
  revoke(user: string, name: string): boolean { return this.#rows(MACHINES_SQL.revoke, this.#now(), user, name).length > 0; }

  #rows(query: string, ...args: (string | number | null)[]) { return this.#store.sql.exec(query, ...args).toArray(); }
}
const machine = (r: Record<string, unknown>): Machine => ({ id: r["id"] as string, user: r["user"] as string, name: r["name"] as string,
  createdAt: r["created_at"] as number, expiresAt: r["expires_at"] as number, usedAt: r["used_at"] as number | null });

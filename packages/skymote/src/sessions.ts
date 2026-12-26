import type { Store } from "@skymote/sandbox";

export const DAY_MS = 86_400_000;
export const DIRECTORY_LIMITS = { sessionActiveMs: 60 * 60_000, dayActiveMs: 300 * 60_000, expireMs: 30 * DAY_MS, unusedMs: DAY_MS, keepDaysMs: 365 * DAY_MS, page: 50, deleteBatch: 20 };
/** `sessions.keepDays` of the deployment. A value that is not valid must not delete anything early. */
export const keepMs = (days: unknown) => (typeof days === "number" && Number.isInteger(days) && days >= 1 ? days * DAY_MS : DIRECTORY_LIMITS.expireMs);
export type DirectoryLimits = typeof DIRECTORY_LIMITS;
export type SessionInfo = { id: string; title: string; createdAt: number; updatedAt: number; pinned: boolean; bytes: number; activeMs: number };
export type Expiry = "gone" | { readonly at: number };

const FIELDS = "id, title, created_at, updated_at, pinned, bytes, active_ms";
/** A session is `new` until its first prompt. Then it is not listed yet, and it does not live long. */
export const NEW_TITLE = "";
/** Every statement of the directory. A test checks that none of them scans a table. */
export const DIRECTORY_SQL = {
  add: "INSERT INTO sessions (id, title, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  get: `SELECT ${FIELDS}, state FROM sessions WHERE id = ? AND state <> 'deleting'`,
  begin: "UPDATE sessions SET state = 'active', updated_at = ?, title = CASE title WHEN '' THEN ? ELSE title END WHERE id = ? AND state = 'new'",
  newest: `SELECT ${FIELDS} FROM sessions WHERE state = 'active' ORDER BY updated_at DESC, id DESC LIMIT ?`,
  older: `SELECT ${FIELDS} FROM sessions WHERE state = 'active' AND (updated_at, id) < (?, ?) ORDER BY updated_at DESC, id DESC LIMIT ?`,
  rename: "UPDATE sessions SET title = ? WHERE id = ? AND state <> 'deleting'",
  pin: "UPDATE sessions SET pinned = ? WHERE id = ? AND state <> 'deleting'",
  touch: "UPDATE sessions SET updated_at = ?, bytes = ?, active_ms = active_ms + ? WHERE id = ? AND state <> 'deleting'",
  markDeleting: "UPDATE sessions SET state = 'deleting' WHERE id = ? AND state <> 'deleting'",
  deleting: "SELECT id FROM sessions WHERE state = 'deleting' AND id > ? ORDER BY id LIMIT ?",
  ids: "SELECT id FROM sessions WHERE id > ? ORDER BY id LIMIT ?",
  remove: "DELETE FROM sessions WHERE id = ? AND state = 'deleting'",
  day: "SELECT active_ms FROM days WHERE day = ?",
  addDay: "INSERT INTO days (day, active_ms) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET active_ms = active_ms + excluded.active_ms",
  dropDays: "DELETE FROM days WHERE day < ?",
} as const;
export const DIRECTORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, active_ms INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS sessions_newest ON sessions (updated_at DESC, id DESC) WHERE state = 'active';
  CREATE INDEX IF NOT EXISTS sessions_deleting ON sessions (id) WHERE state = 'deleting';
  CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, active_ms INTEGER NOT NULL) WITHOUT ROWID;`;

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** One user's list of sessions and their use. */
export class SessionList {
  readonly #store: Store; readonly #limits: DirectoryLimits; readonly #now: () => number;
  constructor(store: Store, options: { limits?: Partial<DirectoryLimits>; now?: () => number } = {}) {
    this.#store = store; this.#limits = { ...DIRECTORY_LIMITS, ...options.limits }; this.#now = options.now ?? Date.now;
    store.sql.exec(DIRECTORY_SCHEMA);
  }
  /** Without a title the session is new. */
  create(title = NEW_TITLE): SessionInfo {
    const id = crypto.randomUUID(), now = this.#now();
    this.#rows(DIRECTORY_SQL.add, id, title.slice(0, 200), title === NEW_TITLE ? "new" : "active", now, now);
    return this.get(id)!;
  }
  /** The first prompt of a new session. It names the session unless that was done before. */
  begin(id: string, title: string): SessionInfo | undefined { this.#rows(DIRECTORY_SQL.begin, this.#now(), title.slice(0, 200), id); return this.get(id); }
  get(id: string): SessionInfo | undefined { const row = this.#rows(DIRECTORY_SQL.get, id)[0]; return row && info(row); }
  /** Newest first. `next` continues after the last session of this page. */
  page(after?: string): { sessions: SessionInfo[]; next?: string } {
    const size = this.#limits.page, [, at, id] = after?.match(/^(\d{1,16})_([0-9a-f-]{36})$/) ?? [];
    if (after !== undefined && !id) throw new Error("Unknown page");
    const rows = id ? this.#rows(DIRECTORY_SQL.older, Number(at), id, size + 1) : this.#rows(DIRECTORY_SQL.newest, size + 1);
    const sessions = rows.slice(0, size).map(info), last = sessions.at(-1);
    return rows.length > size && last ? { sessions, next: `${last.updatedAt}_${last.id}` } : { sessions };
  }
  rename(id: string, title: string) { this.#rows(DIRECTORY_SQL.rename, title.slice(0, 200), id); }
  pin(id: string, pinned: boolean) { this.#rows(DIRECTORY_SQL.pin, pinned ? 1 : 0, id); }

  /** How long a session may still be active: the smaller rest of its own and of today's limit. */
  allowance(id: string): number {
    const session = this.get(id);
    if (!session) return 0;
    const today = Number(this.#rows(DIRECTORY_SQL.day, dayOf(this.#now()))[0]?.["active_ms"] ?? 0);
    return Math.max(0, Math.min(this.#limits.sessionActiveMs - session.activeMs, this.#limits.dayActiveMs - today));
  }
  /** A run ended or reports in between. */
  used(id: string, activeMs: number, bytes: number) {
    const now = this.#now();
    this.#store.transactionSync(() => {
      this.#rows(DIRECTORY_SQL.touch, now, bytes, Math.round(activeMs), id);
      if (this.#rows(DIRECTORY_SQL.day, dayOf(now)).length === 0) this.#rows(DIRECTORY_SQL.dropDays, dayOf(now - this.#limits.keepDaysMs));
      this.#rows(DIRECTORY_SQL.addDay, dayOf(now), Math.round(activeMs));
    });
  }

  /** When a session expires. If that is now, it is marked for deletion. */
  expire(id: string): Expiry {
    const row = this.#rows(DIRECTORY_SQL.get, id)[0], now = this.#now();
    if (!row) return "gone";
    const session = info(row), at = (session.pinned ? now : session.updatedAt) + (row["state"] === "new" ? this.#limits.unusedMs : this.#limits.expireMs);
    if (at > now) return { at };
    this.markDeleting(id);
    return "gone";
  }
  markDeleting(id: string) { this.#rows(DIRECTORY_SQL.markDeleting, id); }
  /** Mark all, also those without a prompt. */
  markAll() { for (let last = "", rows; (rows = this.#rows(DIRECTORY_SQL.ids, last, 100)).length > 0; ) for (const row of rows) this.markDeleting(last = row["id"] as string); }
  deleting(after = ""): string[] { return this.#rows(DIRECTORY_SQL.deleting, after, this.#limits.deleteBatch).map((r) => r["id"] as string); }
  removed(id: string) { this.#rows(DIRECTORY_SQL.remove, id); }

  #rows(query: string, ...args: (string | number | null)[]) { return this.#store.sql.exec(query, ...args).toArray(); }
}
const info = (r: Record<string, unknown>): SessionInfo => ({
  id: r["id"] as string, title: r["title"] as string, createdAt: r["created_at"] as number, updatedAt: r["updated_at"] as number,
  pinned: r["pinned"] === 1, bytes: r["bytes"] as number, activeMs: r["active_ms"] as number });

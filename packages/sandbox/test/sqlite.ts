import { DatabaseSync } from "node:sqlite";
import type { Store } from "../src/index.ts";
/** A Durable Object's SQL interface on Node's SQLite. */
export function memoryStore(): Store & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    sql: { exec(query, ...args) { if (args.length === 0 && /;\s*\S/.test(query)) { db.exec(query); return { toArray: () => [] }; } const rows = db.prepare(query).all(...args) as Record<string, unknown>[]; return { toArray: () => rows }; } },
    transactionSync(work) { db.exec("BEGIN"); try { const v = work(); db.exec("COMMIT"); return v; } catch (e) { db.exec("ROLLBACK"); throw e; } },
  };
}
/** The steps of a statement that read a whole table or sort it. Reading an index in order up to a LIMIT is fine. */
export function scans(db: DatabaseSync, query: string): string[] {
  const args = Array.from({ length: (query.match(/\?/g) ?? []).length }, () => 1);
  return (db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args) as { detail: string }[]).map((r) => r.detail).filter((d) => (/^SCAN (?!CONSTANT)/.test(d) && !(/ USING (COVERING )?INDEX /.test(d) && /LIMIT \?$/.test(query))) || /TEMP B-TREE/.test(d));
}

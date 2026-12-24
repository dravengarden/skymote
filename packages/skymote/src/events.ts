import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";

/** One message of a transcript, as clients get it. */
export type Entry = { id: number; role: "user" | "assistant" | "tool"; text: string; code?: string[]; error?: true };
/** `partial` replaces the previous partial text. `idle` ends a run; `reason` is set if it had no answer. */
export type SessionEvent = { type: "entry"; entry: Entry } | { type: "partial"; text: string } | { type: "idle"; reason?: string };

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((b) => b.type === "text").map((b) => b.text).join("") : "";

export function entriesOf(records: readonly EntryRecord[]): Entry[] {
  return records.flatMap((record) => (record.model ?? []).flatMap((m): Entry[] => {
    const id = Number(record.id), text = textOf(m.content);
    if (m.role === "user") return [{ id, role: "user", text }];
    if (m.role === "toolResult") return [{ id, role: "tool", text, ...(m.isError ? { error: true as const } : {}) }];
    if (m.role !== "assistant") return [];
    const code = m.content.flatMap((b) => b.type === "toolCall" ? [String(b.arguments["code"] ?? "")] : []);
    // A failed model request has no text of its own. Its reason must also reach a client that connects later.
    if (m.stopReason === "error") return [{ id, role: "assistant", text: text || (m.errorMessage ?? "The model failed").slice(0, 1000), error: true }];
    return [{ id, role: "assistant", text, ...(code.length ? { code } : {}) }];
  }));
}

/** Turns successive views of a conversation into events: each new entry once, and the answer while it is written. */
export class EventFeed {
  #last: number; #partial = "";
  /** `last` is the newest entry clients already have. */
  constructor(last: number) { this.#last = last; }
  next(view: ConversationView): SessionEvent[] {
    const events: SessionEvent[] = [], fresh = view.entries.filter((e) => Number(e.id) > this.#last);
    if (fresh.length) { this.#last = Number(fresh.at(-1)!.id); this.#partial = ""; events.push(...entriesOf(fresh).map((entry) => ({ type: "entry" as const, entry }))); }
    const live = view.docs["pi.live"] as { generation?: { message?: { content?: unknown } } } | undefined;
    const partial = textOf(live?.generation?.message?.content);
    if (partial && partial !== this.#partial) { this.#partial = partial; events.push({ type: "partial", text: partial }); }
    return events;
  }
}

import type { EntryRecord } from "@earendil-works/pi-durable";

/** One message of a transcript, as clients get it. */
export type Entry = { id: number; role: "user" | "assistant" | "tool"; text: string; code?: string[]; error?: true };
/** Why a run ended: `end_turn` if it was finished, otherwise as in ACP. */
export type End = { reason: string; message?: string };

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

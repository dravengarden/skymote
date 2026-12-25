import type { ContentBlock, SessionUpdate, StateUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import { BUILT_INS } from "../connections/definitions.ts";

/** The entry of a prompt that has more than text. Its data keeps the blocks as they came, because the model gets only text. */
export const PROMPT_ENTRY = "skymote.prompt";

const words = (text: string): ContentBlock => ({ type: "text", text });
const textOf = (content: unknown, type = "text"): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((b) => b.type === type).map((b) => String(b[type] ?? "")).join("") : "";
const code = (text: string): ContentBlock => {
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return words(`${fence}js\n${text}\n${fence}`);
};
const shown = (...blocks: ContentBlock[]) => blocks.map((content) => ({ type: "content" as const, content }));

/** The ID of the message that an entry is. It is the same live, in a replay and after a restart. */
export const messageOf = (entry: number) => `e${entry}`;
/** An answer exists before its entry does, so it is named after the task that writes it. A repeated attempt replaces it. */
const answerOf = (task: unknown) => `t${task}`;

type Call = { id: string; script: ContentBlock };

/** Turns the entries of a conversation, in their order, into updates. */
export class Transcript {
  /** Calls without a result, by the model's own ID, which need not be unique in a conversation. */
  readonly #open = new Map<string, Call>();

  of(records: readonly EntryRecord[]): SessionUpdate[] { return records.flatMap((r) => (r.model ?? []).flatMap((m) => this.#message(r, m)).map((u) => ({ ...u, _meta: { "skymote/entry": Number(r.id) } }))); }

  #message(record: EntryRecord, m: NonNullable<EntryRecord["model"]>[number]): SessionUpdate[] {
    const messageId = messageOf(Number(record.id));
    if (record.kind === "pi.compaction") return [{ sessionUpdate: "compaction_update", compactionId: messageId, status: "completed" }];
    if (m.role === "user") {
      const kept = record.kind === PROMPT_ENTRY ? (record.data as { prompt: ContentBlock[] }).prompt : undefined;
      // A prompt comes only between steps. A call without a result here belongs to work that was stopped.
      return [...this.abandon(), { sessionUpdate: "user_message", messageId, content: kept ?? [words(textOf(m.content))] }];
    }
    if (m.role === "toolResult") {
      const call = this.#open.get(m.toolCallId);
      this.#open.delete(m.toolCallId);
      return [{ sessionUpdate: "tool_call_update", toolCallId: call?.id ?? m.toolCallId, status: m.isError ? "failed" : "completed",
        content: shown(...(call ? [call.script] : []), words(textOf(m.content))) }];
    }
    if (m.role !== "assistant") return [];
    const id = record.byTaskId === undefined ? messageId : answerOf(record.byTaskId);
    const updates = message(id, textOf(m.content, "thinking"), textOf(m.content));
    // An answer that failed or was cut off is written with its calls, but they never run.
    for (const b of m.content) if (b.type === "toolCall" && m.stopReason === "toolUse") {
      const script = String(b.arguments["code"] ?? ""), call = { id: `${id}/${b.id}`, script: code(script) };
      this.#open.set(b.id, call);
      updates.push({ sessionUpdate: "tool_call_update", toolCallId: call.id, name: b.name, title: titleOf(script), kind: "execute", status: "in_progress", content: shown(call.script) });
    }
    return updates;
  }

  /** The call that runs now, with what its script has done so far. Its result replaces this. */
  progress(steps: string): SessionUpdate[] {
    const call = [...this.#open.values()][0];
    return call ? [{ sessionUpdate: "tool_call_update", toolCallId: call.id, content: shown(call.script, words(steps)) }] : [];
  }

  /** Nothing runs any more, so these calls will never have a result. */
  abandon(): SessionUpdate[] {
    const calls = [...this.#open.values()];
    this.#open.clear();
    return calls.map(({ id }) => ({ sessionUpdate: "tool_call_update", toolCallId: id, status: "cancelled" }));
  }
}

function message(messageId: string, thought: string, text: string): SessionUpdate[] {
  return [...(thought ? [{ sessionUpdate: "agent_thought" as const, messageId, content: [words(thought)] }] : []),
    ...(text ? [{ sessionUpdate: "agent_message" as const, messageId, content: [words(text)] }] : [])];
}

/** A script often begins with a comment that says what it is for. */
function titleOf(script: string) {
  const comment = script.split("\n").find((l) => l.trim() !== "" && !l.startsWith("// @options"))?.match(/^\s*\/\/\s*(.+)/)?.[1];
  return (comment ?? "Run a script").slice(0, 200);
}

type Live = {
  run?: { taskId: unknown }; generation?: { message?: { content?: unknown } };
  nestedTools?: { name: string; status: string; arguments: Record<string, unknown>; summary?: { isError: boolean; durationMs?: number; error?: string } }[];
};

function stepsOf(live: Live): string {
  return (live.nestedTools ?? []).map((s) => {
    const builtIn = BUILT_INS.has(s.name);
    const end = s.summary ? s.summary.isError ? ` — failed${builtIn && s.summary.error ? `: ${s.summary.error.split("\n")[0]}` : ""}` : ` — ${((s.summary.durationMs ?? 0) / 1000).toFixed(1)} s` : " …";
    if (!builtIn) return `- ${s.name}${end}`;
    const about = s.arguments["command"] ?? s.arguments["path"] ?? s.arguments["name"] ?? s.arguments["id"] ?? "";
    return `- ${s.name} \`${String(about).split("\n")[0]!.replaceAll("`", "'").slice(0, 200)}\`${end}`;
  }).join("\n");
}

type Version = { readonly version: number; readonly update: StateUpdate };
/** `stopped` is the last time that work was stopped by the user, although other work went on at once. Each client has to know. */
export type State = Version & { readonly stopped?: Version };

/** What a feed reads from the session. */
export interface Source {
  /** Entries after `after`, the oldest first. `more` if there are others behind them. */
  page(after: number): Promise<{ records: readonly EntryRecord[]; more: boolean }>;
  /** The newest view of the current or last run, if there was one since the object woke up. */
  readonly view: ConversationView | undefined;
  /** What the session does. The version changes with it. */
  readonly state: State;
  /** What the session has cost so far. The version changes with it; 0 is nothing. */
  readonly cost?: { readonly version: number; readonly update: SessionUpdate } | undefined;
}

/**
 * What one client still has to be told. It compares the session with what the client has, so a slow client skips
 * intermediate states of an answer, and a replay is nothing but a client that has nothing yet.
 */
export class Feed {
  readonly #source: Source; #transcript = new Transcript();
  #last: number; #behind: boolean; #known: boolean; #replay: boolean;
  #state: number | undefined; #partial = { id: "", thought: "", text: "" }; #steps = ""; #cost = 0;

  /** `last` is the newest entry the client has. With `replay` it is told when it has everything. If it is `behind`, no call was open at `last`. */
  constructor(source: Source, last: number, options: { replay?: boolean; behind?: boolean } = {}) {
    const { replay = false, behind = replay } = options;
    this.#source = source; this.#last = last; this.#replay = replay; this.#behind = behind; this.#known = behind || last === 0;
  }

  /** The next updates, or none if the client has everything. */
  async next(): Promise<SessionUpdate[]> {
    for (;;) {
      if (this.#behind) {
        const { records, more } = await this.#source.page(this.#last);
        this.#last = Number(records.at(-1)?.id ?? this.#last); this.#behind = more;
        const updates = this.#transcript.of(records);
        if (!more && this.#replay) {
          this.#replay = false;
          if (this.#source.state.update.state === "idle") updates.push(...this.#transcript.abandon());
          updates.push({ sessionUpdate: "replay_complete" }, ...this.#newState(), ...this.#newCost());
        }
        if (updates.length) return updates;
        continue;
      }
      const { view } = this.#source;
      if (view && Number(view.before ?? 0) > this.#last) { this.#behind = true; continue; } // it was too slow for the window
      return [...(view ? this.#live(view) : []), ...this.#newCost(), ...this.#newState()];
    }
  }

  /** The client may have missed the last updates. What an entry says can be repeated, a piece of text cannot. */
  repeat(last = this.#last) { this.#last = Math.min(this.#last, last); this.#partial = { id: "", thought: "", text: "" }; this.#steps = ""; this.#state = undefined; this.#cost = 0; }
  get replaying() { return this.#replay; }

  #newCost(): SessionUpdate[] {
    const cost = this.#source.cost;
    if (!cost || cost.version === this.#cost) return [];
    this.#cost = cost.version;
    return [cost.update];
  }
  #newState(): SessionUpdate[] {
    const { version, update, stopped } = this.#source.state, known = this.#state;
    if (version === known) return [];
    this.#state = version;
    return [...(stopped && known !== undefined && stopped.version > known ? [{ sessionUpdate: "state_update", ...stopped.update } as SessionUpdate] : []), ...(update.state === "idle" ? this.#transcript.abandon() : []), { sessionUpdate: "state_update", ...update } as SessionUpdate];
  }

  #live(view: ConversationView): SessionUpdate[] {
    if (!this.#known) { this.#known = true; this.#transcript.of(view.entries.filter((e) => Number(e.id) <= this.#last)); } // open calls
    const fresh = view.entries.filter((e) => Number(e.id) > this.#last), updates = this.#transcript.of(fresh);
    if (fresh.length) { this.#last = Number(fresh.at(-1)!.id); this.#steps = ""; }
    const live = (view.docs["pi.live"] ?? {}) as Live, content = live.generation?.message?.content;
    if (live.run && content) {
      const now = { id: answerOf(live.run.taskId), thought: textOf(content, "thinking"), text: textOf(content) }, old = this.#partial;
      if (old.id !== now.id) this.#partial = { id: now.id, thought: "", text: "" };
      updates.push(...grown(now.id, "agent_thought", this.#partial.thought, now.thought), ...grown(now.id, "agent_message", this.#partial.text, now.text));
      this.#partial = now;
    }
    const steps = stepsOf(live);
    if (steps && steps !== this.#steps) { this.#steps = steps; updates.push(...this.#transcript.progress(steps)); }
    return updates;
  }
}

/** Send only what was added, or everything if the text did not just grow. */
function grown(messageId: string, kind: "agent_thought" | "agent_message", old: string, now: string): SessionUpdate[] {
  if (now === old || now === "") return [];
  if (old !== "" && now.startsWith(old)) return [{ sessionUpdate: `${kind}_chunk`, messageId, content: words(now.slice(old.length)) } as SessionUpdate];
  return [{ sessionUpdate: kind, messageId, content: [words(now)] } as SessionUpdate];
}

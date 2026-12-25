import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { withDeadline } from "@skymote/sandbox";
import { Feed, type Source } from "./updates.ts";

/** How the clients of a session are reached. */
export interface Line {
  /** `false` if the client is not there any more. */
  deliver(client: string, updates: SessionUpdate[]): Promise<boolean>;
  /** It has missed something and will not get it, so it has to connect again. */
  drop(client: string): Promise<unknown>;
  /** A client that missed a delivery cannot serve reads, even while updates are retried. */
  unavailable?(client: string): void;
}
type Store = { get<T>(key: string): T | undefined; put(key: string, value: unknown): void; delete(key: string): unknown };
type Subscriber = { readonly feed: Feed; readonly ready: PromiseWithResolvers<void>; pumping?: Promise<void>; again: boolean };
const subscriber = (feed: Feed): Subscriber => {
  const ready = Promise.withResolvers<void>();
  ready.promise.catch(() => {}); // most of the time nobody waits
  return { feed, ready, again: false };
};
/** About so many characters are delivered at once. */
const PIECE = 250_000;

const KEY = "subscribers";

/**
 * The clients that watch a session. Their names are stored, so that both ends can sleep. There is one delivery at a time per
 * client; what happens meanwhile is in the next one.
 */
export class Subscribers {
  readonly #source: Source; readonly #line: Line; readonly #store: Store; readonly #limits: { deliverMs: number; retryMs: number[] };
  readonly #live = new Map<string, Subscriber>();
  constructor(source: Source, line: Line, store: Store, limits = { deliverMs: 30_000, retryMs: [200, 1000, 5000] }) { this.#source = source; this.#line = line; this.#store = store; this.#limits = limits; }

  get names(): string[] { return this.#store.get<string[]>(KEY) ?? []; }

  /** Returns when the client has the history it asked for; work that goes on is told later. `false` if it left meanwhile. Fails if it cannot be told. */
  async add(client: string, last: number, replay: boolean): Promise<boolean> {
    const before = this.#live.get(client);
    const added = subscriber(new Feed(this.#source, last, { replay }));
    this.#live.set(client, added);
    if (!this.names.includes(client)) this.#store.put(KEY, [...this.names, client]);
    await before?.pumping; // it stops by itself, but its last delivery must not arrive in the middle of this
    void this.#pump(client, added);
    await added.ready.promise;
    return this.#live.get(client) === added;
  }

  remove(client: string) {
    this.#line.unavailable?.(client);
    this.discard(client);
  }

  /** Roll back an unfinished subscription without changing the session's provider. */
  discard(client: string) {
    this.#live.delete(client);
    const names = this.names;
    if (!names.includes(client)) return;
    const rest = names.filter((n) => n !== client);
    if (rest.length) this.#store.put(KEY, rest); else this.#store.delete(KEY);
  }

  /** After the object started: those who are not known here have everything up to `last`, and maybe more. Nothing ran then. */
  restore(last: number) { for (const name of this.names) if (!this.#live.has(name)) this.#live.set(name, subscriber(new Feed(this.#source, last, { behind: true }))); }

  /** Something changed. */
  wake() { for (const [client, subscriber] of this.#live) void this.#pump(client, subscriber); }

  /** Wait until everyone, or only this client, has everything. */
  async settled(only?: string) { await Promise.all([...this.#live].filter(([client]) => only === undefined || client === only).map(([client, subscriber]) => this.#pump(client, subscriber))); }

  #pump(client: string, s: Subscriber): Promise<void> {
    s.again = true;
    return (s.pumping ??= this.#run(client, s).then(() => s.ready.resolve(), (error) => { // it clears `pumping` itself
      console.error("a client is given up", error);
      if (this.#live.get(client) === s) { this.remove(client); void this.#line.drop(client).catch(() => {}); }
      s.ready.reject(error);
    }));
  }
  async #run(client: string, s: Subscriber) {
    await null; // `pumping` is set first
    try {
      while (s.again) {
        s.again = false;
        for (let updates; this.#live.get(client) === s && (updates = await s.feed.next()).length > 0; ) {
          if (this.#live.get(client) !== s) return;
          for (const piece of pieces(updates)) if (!(await this.#deliver(client, s, piece))) { if (this.#live.get(client) === s) this.remove(client); return; }
          if (!s.feed.replaying) s.ready.resolve();
        }
      }
    } finally {
      s.pumping = undefined; // in the same turn as the last look at `again`, or a change in between would be lost
    }
  }
  /** A failed delivery may have arrived. It is repeated in a form that does no harm then. */
  async #deliver(client: string, s: Subscriber, updates: SessionUpdate[]): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      try { return await withDeadline(this.#limits.deliverMs, undefined, "delivery", () => this.#line.deliver(client, updates)); } catch (error) {
        if (this.#live.get(client) === s) this.#line.unavailable?.(client);
        const pause = this.#limits.retryMs[attempt];
        if (pause === undefined) throw error;
        await new Promise((r) => setTimeout(r, pause));
        updates = updates.filter((u) => !u.sessionUpdate.endsWith("_chunk"));
        s.feed.repeat(); s.again = true;
      }
    }
  }
}

/** A page of long entries would be too much for one message between objects. */
function* pieces(updates: SessionUpdate[]): Generator<SessionUpdate[]> {
  let piece: SessionUpdate[] = [], size = 0;
  for (const update of updates) {
    piece.push(update);
    if ((size += JSON.stringify(update).length) >= PIECE) { yield piece; piece = []; size = 0; }
  }
  if (piece.length) yield piece;
}

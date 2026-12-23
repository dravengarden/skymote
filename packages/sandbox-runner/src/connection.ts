/** The parts of a WebSocket used here. Workers, browsers and Node have them. */
export type Socket = {
  send(data: string | Uint8Array): void;
  close(code?: number): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: any) => void): void;
};
export type ConnectionOptions = {
  /** Open a socket to the runner, with a fresh identity token. */
  readonly connect: (signal: AbortSignal) => Promise<Socket>;
  readonly idleMs?: number; readonly pingMs?: number; readonly silenceMs?: number; readonly connectMs?: number; readonly attempts?: number;
};
/** The runner has answered: asking again would not help. */
export class Refused extends Error { readonly status: number; constructor(status: number, message: string) { super(message); this.status = status; } }

type Request = { do: string; [field: string]: unknown };
type Waiting = { readonly id: number; readonly request: Request; readonly data: Uint8Array | undefined; hash?: string; full: boolean; resolve(value: any): void; reject(error: unknown): void };

/** Compressing less than this saves no packet. */
const COMPRESS_FROM = 1024;
/** Same number as in the runner, which remembers files from this size on. */
const REMEMBER_FROM = 4096;

/**
 * One connection for everything that a session does on a machine. It opens with the first request and closes when
 * nobody has used it for a while: an open socket keeps a Durable Object awake. When it is lost, everything without an
 * answer is sent again, which every request of the runner allows.
 */
export class Connection {
  readonly #options: Required<ConnectionOptions>;
  readonly #waiting = new Map<number, Waiting>();
  #socket: Socket | undefined; #opening: Promise<void> | undefined; #sent = new Set<string>();
  /** Connections in a row that brought no answer. */
  #useless = 0; #wanted = false;
  #lost: () => void = () => {};
  #next = 1; #heard = 0; #used = 0; #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: ConnectionOptions) { this.#options = { idleMs: 60_000, pingMs: 10_000, silenceMs: 25_000, connectMs: 15_000, attempts: 8, ...options }; }

  /** Send a request and wait for its answer. Aborting ends only the waiting. `data` is sent once per connection. */
  call(request: Request, signal: AbortSignal | undefined, data?: Uint8Array): Promise<any> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const id = this.#next++, onAbort = () => one.reject(signal!.reason);
      const end = () => { this.#waiting.delete(id); this.#used = Date.now(); signal?.removeEventListener("abort", onAbort); };
      const one: Waiting = { id, request, data, full: false, resolve: (v) => { end(); resolve(v); }, reject: (e) => { end(); reject(e); } };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiting.set(id, one);
      this.#used = Date.now();
      if (this.#socket) void this.#send(this.#socket, one); else this.open();
    });
  }

  /** Connect now, because requests are likely to come. */
  open(): void { this.#wanted = true; this.#opening ??= this.#open().finally(() => { this.#opening = undefined; if (this.#waiting.size && !this.#socket) this.open(); }); }
  /** Nobody needs the connection at the moment. */
  close(): void { if (this.#waiting.size) return; this.#wanted = false; this.#drop(1000); }

  async #open() {
    while (!this.#socket && (this.#wanted || this.#waiting.size)) {
      // Some randomness, so that sessions do not come back all at once.
      if (this.#useless) await new Promise((r) => setTimeout(r, Math.min(250 * 2 ** (this.#useless - 1), 8000) * (0.5 + Math.random() / 2)));
      if (!this.#wanted && !this.#waiting.size) return;
      const own = new AbortController(), timer = setTimeout(() => own.abort(new Error("The machine did not answer")), this.#options.connectMs);
      try {
        this.#useless++; // until it answers something
        const late = new Promise<never>((_, reject) => own.signal.addEventListener("abort", () => reject(own.signal.reason), { once: true }));
        const connecting = this.#options.connect(own.signal);
        connecting.then((socket) => { if (own.signal.aborted) socket.close(1000); }).catch(() => {});
        const socket = await Promise.race([connecting, late]);
        if (this.#wanted || this.#waiting.size) this.#use(socket); else { try { socket.close(1000); } catch { /* it is closed */ } }
      } catch (error) { this.#failed(error); } finally { clearTimeout(timer); }
    }
  }
  /** Too many connections in a row brought nothing: tell everybody who waits. */
  #failed(error: unknown) {
    if (!this.#waiting.size) this.#wanted = false; // connecting early was only a guess
    if (this.#useless < this.#options.attempts) return;
    this.#useless = 0; this.#wanted = false;
    for (const one of [...this.#waiting.values()]) one.reject(new Error(`The machine is not reachable: ${error instanceof Error ? error.message : error}`));
  }

  #use(socket: Socket) {
    this.#socket = socket; this.#sent = new Set(); this.#heard = this.#used = Date.now();
    const lost = () => {
      if (this.#socket !== socket) return;
      this.#drop();
      this.#wanted = false;
      if (this.#useless) this.#failed("the connection ends without an answer");
      if (this.#waiting.size) this.open();
    };
    this.#lost = lost;
    socket.addEventListener("message", (event) => { if (this.#socket === socket) { this.#heard = Date.now(); void this.#receive(event.data).catch(lost); } });
    socket.addEventListener("close", lost); socket.addEventListener("error", lost);
    this.#timer = setInterval(() => {
      const now = Date.now();
      if (now - this.#heard > this.#options.silenceMs) return lost(); // broken connections often do not say so
      if (!this.#waiting.size && now - this.#used > this.#options.idleMs) return this.close();
      try { socket.send("ping"); } catch { lost(); }
    }, this.#options.pingMs);
    for (const one of this.#waiting.values()) void this.#send(socket, one);
  }
  #drop(code?: number) {
    clearInterval(this.#timer);
    const socket = this.#socket;
    this.#socket = undefined;
    try { socket?.close(code); } catch { /* it is closed */ }
  }

  async #send(socket: Socket, one: Waiting) {
    try {
      let message: Request & { id: number } = { id: one.id, ...one.request };
      if (one.data) {
        if (one.data.length >= REMEMBER_FROM) one.hash ??= hex(await crypto.subtle.digest("SHA-256", one.data as Uint8Array<ArrayBuffer>));
        message = one.hash !== undefined && !one.full && this.#sent.has(one.hash) ? { ...message, sha256: one.hash } : { ...message, data: base64(one.data) };
      }
      const text = JSON.stringify(message), packed = text.length < COMPRESS_FROM ? text : await through(new TextEncoder().encode(text), new CompressionStream("gzip"));
      if (this.#socket !== socket || !this.#waiting.has(one.id)) return; // sent again on the next one, or no longer wanted
      try { socket.send(packed); } catch { return this.#lost(); } // the request stays, for the next connection
      if (one.hash !== undefined && "data" in message) this.#sent.add(one.hash);
    } catch (error) {
      if (this.#socket === socket) one.reject(error);
    }
  }

  async #receive(data: string | ArrayBuffer | Uint8Array) {
    if (data === "pong") { this.#useless = 0; return; }
    const answer = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(await through(data instanceof Uint8Array ? data : new Uint8Array(data), new DecompressionStream("gzip"))));
    this.#useless = 0;
    const one = this.#waiting.get(answer.id);
    if (!one) return;
    if (answer.ok) return one.resolve(answer.ok);
    if (answer.status === 409 && !one.full && this.#socket) { one.full = true; return this.#send(this.#socket, one); } // the runner has forgotten the content
    one.reject(new Refused(Number(answer.status), String(answer.error)));
  }
}

async function through(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream)).arrayBuffer());
}
const hex = (data: ArrayBuffer) => [...new Uint8Array(data)].map((b) => b.toString(16).padStart(2, "0")).join("");
function base64(data: Uint8Array) {
  let text = "";
  for (let i = 0; i < data.length; i += 0x8000) text += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(text);
}

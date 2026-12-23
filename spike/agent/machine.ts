// Client of the runner on our machine. All running commands share one waiting request.
export class Machine {
  pending = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void }>();
  current?: AbortController;
  looping = false;
  constructor(private env: { MACHINE?: { fetch: typeof fetch }; MACHINE_TOKEN?: { getToken(): Promise<any> } }) {}
  retries = 0;
  // Every request can be repeated safely, so a lost connection is retried.
  async raw(path: string, body: unknown, signal?: AbortSignal, ms = 40_000): Promise<any> {
    for (let i = 0; ; i++) {
      try { return await this.once(path, body, signal, ms); } catch (e: any) {
        if (signal?.aborted || i >= 5 || /^machine 4/.test(e.message)) throw e;
        this.retries++;
        await new Promise((r) => setTimeout(r, 200 * 2 ** i));
      }
    }
  }
  async once(path: string, body: unknown, signal?: AbortSignal, ms = 40_000) {
    if (!this.env.MACHINE || !this.env.MACHINE_TOKEN) throw new Error("no machine configured");
    const t = await this.env.MACHINE_TOKEN.getToken();
    const token = typeof t === "string" ? t : t.token;
    const late = new AbortController(), timer = setTimeout(() => late.abort(new Error("timeout")), ms); // cleared below: a live timer keeps the object billed
    try {
    const r = await this.env.MACHINE.fetch(`http://runner.internal/${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: signal ? AbortSignal.any([late.signal, signal]) : late.signal });
    const text = await r.text();
    if (!r.ok) throw new Error(`machine ${r.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
    } finally { clearTimeout(timer); }
  }
  call(path: string, body: unknown) { return this.raw(path, body); }
  async exec(op: string, box: string, command: string, timeoutMs: number, signal?: AbortSignal) {
    if (timeoutMs > 600_000) throw new Error("timeout_ms is at most 600000");
    const quick = await this.raw("run", { op, box, command, timeoutMs }); // same op twice starts it once; answers within 2 s
    if (quick[op]) return quick[op];
    return new Promise<any>((resolve, reject) => {
      this.pending.set(op, { resolve, reject });
      signal?.addEventListener("abort", () => { // the script ended: stop the command too
        if (!this.pending.delete(op)) return;
        this.current?.abort("aborted");
        this.raw("stop", { op }).catch(() => {}).then(() => reject(new Error("aborted")));
      });
      this.current?.abort("new command");
      void this.loop();
    });
  }
  private async loop() {
    if (this.looping) return;
    this.looping = true;
    let fails = 0;
    while (this.pending.size) {
      this.current = new AbortController();
      try {
        const done = await this.raw("wait", { ops: [...this.pending.keys()], ms: 25_000 }, this.current.signal);
        fails = 0;
        for (const [op, v] of Object.entries<any>(done)) { this.pending.get(op)?.resolve(v); this.pending.delete(op); }
      } catch (e) {
        if (this.current.signal.aborted) continue;
        if (++fails > 8) { for (const p of this.pending.values()) p.reject(e); this.pending.clear(); break; }
        await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** fails, 10_000)));
      }
    }
    this.looping = false;
  }
}

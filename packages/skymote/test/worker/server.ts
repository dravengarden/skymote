// The real Workers in `wrangler dev`, with the scripted model of `entry.ts`.
import assert from "node:assert/strict"; import { spawn, type ChildProcess } from "node:child_process"; import { mkdtempSync, rmSync } from "node:fs"; import net from "node:net"; import { tmpdir } from "node:os"; import path from "node:path"; import { after, before } from "node:test";

const root = path.resolve(import.meta.dirname, "../../../.."), state = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "skymote-test-"));
let dev: ChildProcess, log = "";
export let base = "";
export const output = () => log;
const free = () => new Promise<number>((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as net.AddressInfo; s.close(() => r(port)); }); });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const api = async (method: string, at: string, body?: unknown, token = "test-token") => { const r = await fetch(base + at, { method, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, ...(await r.json() as Record<string, any>) } as Record<string, any>; };
export const raw = async (at: string, ...args: unknown[]) => (await fetch(`${base}/test/${at}`, { method: "POST", body: JSON.stringify(args) })).json() as Promise<any>;
export const until = async <T>(what: string, f: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> => { for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const v = await f().catch(() => undefined); if (v) return v as T; } throw new Error(`timeout: ${what}\n${log.replace(/^.*(GET|POST) .*$/gm, "").replace(/\n+/g, "\n").slice(-2500)}`); };
export const start = async (text: string) => { const r = await api("POST", "/sessions", { text }); assert.equal(r.status, 202, JSON.stringify(r)); return r["id"] as string; };
export const answer = (id: string, ms?: number) => until("answer", async () => { const s = await api("GET", `/sessions/${id}`); const last = s["entries"]?.at(-1); return s["busy"] === false && last?.role === "assistant" && !last.code ? last.text as string : undefined; }, ms);

before(async () => {
  const port = await free();
  dev = spawn("npx", ["wrangler", "dev", "-c", path.join(import.meta.dirname, "wrangler.jsonc"), "-c", path.join(root, "packages/script-worker/wrangler.jsonc"), "--port", String(port), "--inspector-port", String(await free()), "--persist-to", state, "--local"], { cwd: root, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }, detached: true });
  for (const s of [dev.stdout!, dev.stderr!]) s.on("data", (d) => { log += d; });
  base = `http://127.0.0.1:${port}`; await until("server", async () => (await fetch(base)).status === 401, 90_000);
});
after(() => { try { process.kill(-dev.pid!, "SIGTERM"); } catch { /* ended */ } rmSync(state, { recursive: true, force: true }); if (process.env["SHOW_LOG"]) console.log(log); });

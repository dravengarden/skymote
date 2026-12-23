import { readFileSync } from "node:fs";
export const BASE = "https://skymote-spike-agent.dravengarden.workers.dev";
export const KEY = readFileSync(new URL("../.state/secret", import.meta.url), "utf8").trim();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function op(s, path, body = {}) {
  const r = await fetch(`${BASE}/${s}/${path}`, { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify(body) });
  const t = await r.text(); try { return JSON.parse(t); } catch { return { error: `${r.status} ${t.slice(0, 200)}` }; }
}
export async function finish(s, id, max = 900_000) {
  const end = Date.now() + max; let last;
  while (Date.now() < end) { last = await op(s, "wait", { op: id }); if (!last.error && last.status !== "running") return last; if (last.error) await sleep(1000); }
  return { timeout: true, last };
}
export const script = async (s, code, id = crypto.randomUUID()) => { const r = await op(s, "submit", { faux: true, op: id, prompt: "RUN\n" + code }); if (r.error) console.log("submit", r); return id; };
export const run = async (s, code) => { const t = Date.now(); const r = await finish(s, await script(s, code)); return { ...r, ms: Date.now() - t }; };
export const uid = (p) => `${p}-${Date.now().toString(36)}`;

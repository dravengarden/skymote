#!/usr/bin/env node
import { readFileSync } from "node:fs"; import { createInterface } from "node:readline/promises"; import { homedir } from "node:os"; import path from "node:path"; import { parseArgs } from "node:util";
import type { Entry, SessionEvent } from "../src/events.ts";
import type { Use } from "../src/budget.ts";
import type { SessionInfo } from "../src/sessions.ts";

const USAGE = `skymote "<prompt>"              start a session
skymote -s <id> "<prompt>"      continue one
skymote list | show <id> | stop <id> | pin <id> | unpin <id> | rm <id>
skymote usage                   what the model cost, and the budgets
skymote apply <directory>       deploy what the directory says, after showing it
                                --dry-run, --yes, --allow-access-change, --secrets-file <file>
<id> may be shortened. -v also prints scripts and their output.
Address and token: SKYMOTE_URL and SKYMOTE_TOKEN, or the files url and token in ~/.config/skymote.`;
const setting = (name: string) => {
  const value = process.env[`SKYMOTE_${name.toUpperCase()}`]; if (value) return value;
  try { return readFileSync(path.join(process.env["XDG_CONFIG_HOME"] ?? path.join(homedir(), ".config"), "skymote", name), "utf8").trim(); } catch { throw new Error(`No ${name} is set.\n${USAGE}`); }
};
const { values, positionals } = parseArgs({ allowPositionals: true, options: { session: { type: "string", short: "s" }, verbose: { type: "boolean", short: "v" }, help: { type: "boolean", short: "h" },
  "dry-run": { type: "boolean" }, yes: { type: "boolean" }, "allow-access-change": { type: "boolean" }, "secrets-file": { type: "string" } } });

async function api<T>(method: string, at: string, body?: unknown): Promise<T> {
  const response = await fetch(setting("url") + at, { method, headers: { authorization: `Bearer ${setting("token")}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`);
  return value;
}
async function find(id: string | undefined): Promise<string> {
  if (!id) throw new Error(USAGE);
  if (id.length === 36) return id;
  const hits: string[] = []; let after: string | undefined;
  do { const page = await api<{ sessions: SessionInfo[]; next?: string }>("GET", `/sessions${after ? `?after=${after}` : ""}`); hits.push(...page.sessions.filter((s) => s.id.startsWith(id)).map((s) => s.id)); after = page.next; } while (after);
  if (hits.length !== 1) throw new Error(hits.length ? `${id} is not unique` : `No session ${id}`);
  return hits[0]!;
}
function print(entry: Entry) {
  if (entry.role === "user") return;
  if (entry.role === "assistant" && entry.error) { console.error(entry.text); process.exitCode = 1; }
  else if (entry.role === "assistant") { process.exitCode = 0; // a retry succeeded
    if (values.verbose) for (const code of entry.code ?? []) console.error(`\x1b[2m> ${code.replaceAll("\n", "\n> ")}\x1b[0m`); if (entry.text.trim()) console.log(entry.text.trim()); }
  else if (values.verbose) console.error(`\x1b[2m${entry.text}\x1b[0m`);
}
/** Print a session's new entries until its run ends. A lost connection is resumed from the last printed entry. */
async function follow(id: string, last: number) {
  const show = (entry: Entry) => { if (entry.id > last) { last = entry.id; print(entry); } };
  for (let tries = 0; tries < 10; tries++) {
    const end = await new Promise<{ reason?: string } | undefined>((resolve) => {
      const ws = new WebSocket(`${setting("url").replace(/^http/, "ws")}/sessions/${id}/events`, { headers: { authorization: `Bearer ${setting("token")}` } } as never);
      const finish = (v?: { reason?: string }) => { clearInterval(ping); resolve(v); ws.close(); }, ping = setInterval(() => { if (ws.readyState === 1) ws.send("ping"); }, 30_000);
      ws.onerror = ws.onclose = () => finish();
      ws.onmessage = ({ data }) => { if (data === "pong") return; const event = JSON.parse(String(data)) as SessionEvent; if (event.type === "entry") show(event.entry); else if (event.type === "idle") finish(event); };
      // What happened before the socket was open.
      ws.onopen = async () => { try { const now = await api<{ entries: Entry[]; busy: boolean }>("GET", `/sessions/${id}`); now.entries.forEach(show); if (!now.busy) finish({}); } catch { finish(); } };
    });
    if (end) { if (end.reason) { console.error(`Ended without an answer: ${end.reason}`); process.exitCode = 1; } return; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("The connection was lost. The session goes on; see `skymote show`.");
}

async function deploy(directory: string) {
  // Only here, so that the other commands start without it.
  const [{ apply }, { Wrangler }] = await Promise.all([import("../src/apply/apply.ts"), import("../src/apply/cloud.ts")]), root = path.resolve(import.meta.dirname, "../../..");
  const ask = async (question: string) => {
    if (!process.stdin.isTTY) return undefined;
    const line = createInterface({ input: process.stdin, output: process.stdout });
    try { return /^y(es)?$/i.test((await line.question(`${question} [y/N] `)).trim()); } finally { line.close(); }
  };
  await apply(directory, root, ({ settings }) => new Wrangler(root, settings.cloudflare.profile), { say: (text) => console.log(text), ask },
    { dryRun: values["dry-run"] === true, yes: values.yes === true, allowAccessChange: values["allow-access-change"] === true, secretsFile: values["secrets-file"] });
}

try {
  const [command, arg] = positionals;
  if (values.help || !command) console.log(USAGE);
  else if (values.session) { const id = await find(values.session), before = await api<{ entries: Entry[] }>("GET", `/sessions/${id}`); await api("POST", `/sessions/${id}`, { text: positionals.join(" ") }); await follow(id, before.entries.at(-1)?.id ?? 0); }
  else if (command === "apply" && positionals.length === 2) await deploy(arg!);
  else if (command === "list" && !arg) for (const s of (await api<{ sessions: SessionInfo[] }>("GET", "/sessions")).sessions) console.log(`${s.id.slice(0, 8)}  ${new Date(s.updatedAt).toISOString().slice(0, 16).replace("T", " ")}  ${s.pinned ? "*" : " "} ${s.title}`);
  else if (command === "usage" && !arg) for (const b of (await api<{ budgets: Use[] }>("GET", "/usage")).budgets) console.log(`${b.window.padStart(4)}  $${b.used.toFixed(4)} of $${b.usd.toFixed(2)}, $${Math.max(0, b.usd - b.used).toFixed(4)} left`);
  else if (command === "show" && positionals.length === 2) for (const e of (await api<{ entries: Entry[] }>("GET", `/sessions/${await find(arg)}`)).entries) { if (e.role === "user") console.log(`\n# ${e.text}\n`); else print(e); }
  else if (command === "stop" && positionals.length === 2) await api("POST", `/sessions/${await find(arg)}/abort`);
  else if ((command === "pin" || command === "unpin") && positionals.length === 2) await api("PATCH", `/sessions/${await find(arg)}`, { pinned: command === "pin" });
  else if (command === "rm" && positionals.length === 2) await api("DELETE", `/sessions/${await find(arg)}`);
  else { const { id } = await api<{ id: string }>("POST", "/sessions", { text: positionals.join(" ") }); console.error(`\x1b[2msession ${id.slice(0, 8)}\x1b[0m`); await follow(id, 0); }
} catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }

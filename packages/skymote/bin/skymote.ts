#!/usr/bin/env node
import { spawn } from "node:child_process"; import { accessSync, chmodSync, constants, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"; import { homedir } from "node:os"; import path from "node:path"; import { createInterface } from "node:readline/promises"; import { parseArgs } from "node:util";
import about from "../package.json" with { type: "json" };
import type { Use } from "../src/budget.ts";
import type { End, Entry } from "../src/events.ts";
import { TOKEN } from "../src/machines.ts";
import { plain } from "../src/plain.ts";
import { EXIT, Problem } from "../src/problem.ts";
import type { SessionInfo } from "../src/sessions.ts";

// What there is. The help, for people and for programs, and the check of the arguments come from here.

const OPTIONS = {
  json: { type: "boolean", about: "one JSON value on stdout and nothing else there; also for errors" },
  version: { type: "boolean", about: "the version of this command" },
  help: { type: "boolean", short: "h", about: "help, also for one command" },
  session: { type: "string", short: "s", value: "id", about: "continue this session" },
  resume: { type: "boolean", about: "choose an earlier session" },
  "no-wait": { type: "boolean", about: "do not wait for the answer; see `wait`" },
  timeout: { type: "string", value: "seconds", about: "stop waiting after that; the work goes on" },
  verbose: { type: "boolean", short: "v", about: "also scripts and their output" },
  after: { type: "string", value: "cursor", about: "the next page, from `next`" },
  yes: { type: "boolean", short: "y", about: "do not ask" },
  "dry-run": { type: "boolean", about: "only show what would change" },
  plan: { type: "string", value: "id", about: "deploy exactly what was shown as this plan, without asking" },
  "allow-access-change": { type: "boolean", about: "also change who has access" },
  directory: { type: "string", short: "C", value: "dir", about: "the directory of the deployment, default ." },
  save: { type: "boolean", about: "use the token on this machine; it is not shown" },
  print: { type: "boolean", about: "print the token, for a pipe to the other machine" },
  url: { type: "string", value: "address", about: "address of Skymote, if it is not configured" },
} as const;
type Option = keyof typeof OPTIONS;
const COMMANDS: Record<string, { args: string; min: number; max: number; options: readonly Option[]; about: string; more?: string }> = {
  chat: { args: "", min: 0, max: 0, options: ["session", "resume"], about: "talk to Skymote in this terminal; also without `chat`", more: "This is acp-cli. The work goes on when it is closed. `?` shows its keys." },
  ask: { args: "<prompt>", min: 1, max: 1, options: ["session", "no-wait", "timeout", "verbose"], about: "give Skymote a task and wait for the answer", more: "`-` reads the prompt from stdin. The session goes on if this command is stopped." },
  wait: { args: "<session>", min: 1, max: 1, options: ["timeout", "verbose"], about: "wait for the answer to the last prompt, or print it" },
  list: { args: "", min: 0, max: 0, options: ["after"], about: "sessions, newest first" },
  show: { args: "<session>", min: 1, max: 1, options: ["verbose"], about: "the conversation" },
  stop: { args: "<session>", min: 1, max: 1, options: [], about: "stop its work" },
  pin: { args: "<session>", min: 1, max: 1, options: [], about: "keep it for ever; others end some time after their last use" },
  unpin: { args: "<session>", min: 1, max: 1, options: [], about: "the opposite" },
  rm: { args: "<session>", min: 1, max: 1, options: ["yes"], about: "delete it with everything in it" },
  status: { args: "", min: 0, max: 0, options: [], about: "address, who this machine is, release, and budgets" },
  machines: { args: "", min: 0, max: 0, options: [], about: "machines that have access" },
  "machines add": { args: "<name>", min: 1, max: 1, options: ["directory", "url", "save", "print"], about: "give a machine its own token",
    more: "Needs the login of Wrangler. A machine that had this name loses its access.\nThis machine:     skymote machines add hawk --save\nAnother machine:  skymote machines add falcon --print | ssh falcon skymote login --url <address>" },
  "machines revoke": { args: "<name>", min: 1, max: 1, options: ["yes"], about: "end the access of a machine" },
  login: { args: "", min: 0, max: 0, options: ["url"], about: "store the token that comes from stdin on this machine" },
  apply: { args: "<directory>", min: 1, max: 1, options: ["dry-run", "plan", "yes", "allow-access-change"], about: "deploy what the directory says, after showing it",
    more: "For programs: run it with --dry-run --json, show the changes to the owner, then use --plan with the id from there.\nIt is refused if anything has changed meanwhile." },
  secrets: { args: "", min: 0, max: 0, options: ["directory"], about: "the secrets a deployment needs, and which have a value" },
  "secrets set": { args: "<name>", min: 1, max: 1, options: ["directory"], about: "give a secret the value that comes from stdin",
    more: "Needs the login of Wrangler. The name has to be in `secrets` of skymote.jsonc. The value is never shown.\nFrom a file:  skymote secrets set SHOP_KEY < key.txt" },
  "secrets rm": { args: "<name>", min: 1, max: 1, options: ["directory", "yes"], about: "delete the value of a secret" },
  help: { args: "[command]", min: 0, max: 2, options: [], about: "this" },
};
const EXITS = { 0: "done", 1: "failed", 2: "wrong use", 3: "a confirmation is needed; nothing was changed", 4: "no access", 5: "still working; the time was over" };

const synopsis = (name: string) => `skymote ${name}${COMMANDS[name]!.args ? ` ${COMMANDS[name]!.args}` : ""}`;
const optionLines = (names: readonly Option[]) => names.map((name) => {
  const o = OPTIONS[name] as { short?: string; value?: string; about: string };
  return `  ${`${o.short ? `-${o.short}, ` : ""}--${name}${o.value ? ` <${o.value}>` : ""}`.padEnd(26)}${o.about}`;
}).join("\n");
function help(name?: string) {
  if (json) return { exitCodes: EXITS, options: Object.fromEntries(Object.entries(OPTIONS).map(([k, v]) => [k, v.about])),
    commands: Object.fromEntries(Object.entries(COMMANDS).filter(([k]) => !name || k === name).map(([k, { args, options, about, more }]) => [k, { usage: synopsis(k), about, ...(more ? { more } : {}), options: [...options, "json"] }])) };
  if (name) { const c = COMMANDS[name]!; return `${synopsis(name)}\n\n${c.about}\n${c.more ? `${c.more}\n` : ""}\n${optionLines([...c.options, "json"])}`; }
  return `${Object.keys(COMMANDS).map((k) => `${synopsis(k).padEnd(34)}${COMMANDS[k]!.about}`).join("\n")}

Every command has --json, for programs, and --help. A session's id may be shortened.
Exit codes: ${Object.entries(EXITS).map(([k, v]) => `${k} ${v}`).join(", ")}.
Address and token: SKYMOTE_URL and SKYMOTE_TOKEN, or the files url and token in ${CONFIG}.`;
}

// Output. For people it is written as it comes; a program gets one value at the end.

const json = process.argv.includes("--json"), fancy = (stream: NodeJS.WriteStream) => stream.isTTY && !process.env["NO_COLOR"];
const say = (text: string) => { if (!json) console.log(plain(text)); }, note = (text: string) => console.error(fancy(process.stderr) ? `\x1b[2m${plain(text)}\x1b[0m` : plain(text));
const usage = (message: string, hint = "See `skymote help`") => new Problem("usage", message, { exit: EXIT.usage, hint });
const short = (id: string) => id.slice(0, 8), date = (at: number | null) => (at === null ? "never" : new Date(at).toISOString().slice(0, 16).replace("T", " "));
const dollars = (budgets: Use[]) => budgets.map((b) => `${b.window.padStart(4)}  $${b.used.toFixed(4)} of $${b.usd.toFixed(2)}, $${Math.max(0, b.usd - b.used).toFixed(4)} left`).join("\n");
async function question(text: string): Promise<boolean | undefined> {
  if (json || !process.stdin.isTTY) return undefined;
  const line = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(es)?$/i.test((await line.question(`${text} [y/N] `)).trim()); } finally { line.close(); }
}
/** Ask before something that cannot be undone. */
async function sure(text: string) {
  const answer = values.yes || await question(text);
  if (answer === undefined) throw new Problem("confirmation_needed", text, { exit: EXIT.confirm, hint: "If this is wanted, use --yes" });
  if (!answer) throw new Problem("declined", "Nothing was changed");
}
async function stdin() {
  if (json && process.stdin.isTTY) throw usage("Nothing comes from stdin", "Pipe it into this command");
  let text = ""; for await (const part of process.stdin.setEncoding("utf8")) text += part;
  return text.trim();
}

// The server.

const CONFIG = path.join(process.env["XDG_CONFIG_HOME"] || path.join(homedir(), ".config"), "skymote");
function setting(name: "url" | "token"): string | undefined {
  const value = process.env[`SKYMOTE_${name.toUpperCase()}`]; if (value) return value;
  try { return readFileSync(path.join(CONFIG, name), "utf8").trim() || undefined; } catch { return undefined; }
}
function address(given = setting("url")): string {
  if (!given) throw new Problem("not_configured", "The address of Skymote is not known", { exit: EXIT.usage, hint: `Use --url, SKYMOTE_URL or the file ${CONFIG}/url` });
  const url = URL.canParse(given) ? new URL(given) : undefined;
  // The token goes there, so it must not go through the open.
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) throw usage(`This is not an https address: ${given}`);
  return url.origin;
}
function store(token: string, url: string) {
  mkdirSync(CONFIG, { recursive: true, mode: 0o700 });
  for (const [name, value] of [["url", url], ["token", token]] as const) {
    const file = path.join(CONFIG, name), fresh = `${file}.${process.pid}`;
    writeFileSync(fresh, `${value}\n`, { mode: 0o600 }); chmodSync(fresh, 0o600); renameSync(fresh, file);
  }
}
async function api<T>(method: string, at: string, body?: unknown, { url = address(), token = setting("token"), ms = 60_000 }: { url?: string; token?: string | undefined; ms?: number } = {}): Promise<T> {
  if (!token) throw new Problem("not_configured", "This machine has no token", { exit: EXIT.access, hint: "Where Wrangler is logged in: `skymote machines add <name> --save`; for others see `skymote help machines add`" });
  let response;
  try { response = await fetch(url + at, { method, redirect: "error", signal: AbortSignal.timeout(Math.max(1, Math.min(60_000, ms))), headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); }
  catch (error) { throw new Problem("unreachable", `${url} cannot be reached: ${(error as { cause?: Error }).cause?.message ?? (error as Error).message}`); }
  const value = await response.json().catch(() => undefined) as (T & { error?: string }) | undefined;
  if (response.ok) { if (value !== null && typeof value === "object") return value; throw new Problem("bad_response", `${url} gave an answer that cannot be read. It is not known whether this was done`); }
  const message = value?.error ?? `HTTP ${response.status}`;
  if (response.status === 401) throw new Problem("no_access", "This machine has no access. Its token is wrong, has ended or was revoked", { exit: EXIT.access, hint: "Add the machine again, see `skymote help machines add`" });
  throw new Problem(response.status === 404 ? "not_found" : response.status === 409 ? "refused" : response.status >= 500 ? "server_failed" : "bad_request", message);
}
type Page = { entries: Entry[]; busy: boolean; end?: End; before?: number };
async function find(id: string): Promise<string> {
  if (id.length === 36) return id;
  if (!/^[0-9a-f-]{4,}$/.test(id)) throw usage(`This is not the id of a session: ${id}`, "Use at least 4 characters of an id from `skymote list`");
  const hits: string[] = []; let after: string | undefined;
  do { const page = await api<{ sessions: SessionInfo[]; next?: string }>("GET", `/sessions${after ? `?after=${after}` : ""}`); hits.push(...page.sessions.filter((s) => s.id.startsWith(id)).map((s) => s.id)); after = page.next; } while (after);
  if (hits.length !== 1) throw new Problem(hits.length ? "not_unique" : "not_found", hits.length ? `${id} is the beginning of ${hits.length} sessions` : `There is no session ${id}`);
  return hits[0]!;
}
/** The newest page, and older ones until `enough`. */
async function pages(id: string, enough: (entries: Entry[]) => boolean, left = () => Infinity): Promise<Page> {
  const get = (query = "") => api<Page>("GET", `/sessions/${id}${query}`, undefined, { ms: left() }), page = await get();
  for (let { before } = page; before !== undefined && !enough(page.entries); ) { const older = await get(`?before=${before}`); page.entries.unshift(...older.entries); before = older.before; }
  return page;
}

// Conversations.

function print(entry: Entry) {
  if (entry.role === "assistant") { if (values.verbose) for (const code of entry.code ?? []) note(`> ${code.replaceAll("\n", "\n> ")}`); if (entry.text.trim()) { if (entry.error) note(entry.text.trim()); else say(entry.text.trim()); } }
  else if (entry.role === "tool" && values.verbose) note(entry.text);
}
/** Print what comes after the entry `last` until nothing runs any more. Without `last` this is what comes after the last prompt. */
async function follow(id: string, last?: number) {
  const end = values.timeout === undefined ? Infinity : Date.now() + Number(values.timeout) * 1000, left = () => end - Date.now(), all: Entry[] = [];
  for (let failures = 0, pause = 500; ; pause = Math.min(2000, pause * 1.5)) {
    let page: Page | undefined;
    try { page = await pages(id, (entries) => entries.some((e) => last === undefined ? e.role === "user" : e.id <= last), left); failures = 0; } catch (error) {
      if (!(error instanceof Problem) || !["unreachable", "server_failed", "bad_response"].includes(error.code) || (left() > 0 && ++failures === 10)) throw error;
    }
    if (page) {
      last ??= page.entries.findLast((e) => e.role === "user")?.id ?? 0;
      for (const entry of page.entries) if (entry.id > last) { last = entry.id; all.push(entry); if (!json) print(entry); }
      if (!page.busy) {
        const answer = all.findLast((e) => e.role === "assistant"), done = answer && !answer.error && !answer.code && (page.end?.reason ?? "end_turn") === "end_turn";
        const result = { session: id, answer: answer && !answer.error ? answer.text.trim() : null, end: page.end ?? null, ...(values.verbose ? { entries: all } : {}) };
        if (done) return result;
        const why = page.end?.message ?? (answer?.error ? answer.text : page.end?.reason === "cancelled" ? "The work was stopped" : `It ended without an answer${page.end ? ` (${page.end.reason})` : ""}`);
        throw new Problem("no_answer", why, { data: result });
      }
    }
    if (left() <= 0) throw new Problem("still_working", `Session ${short(id)} is still working`, { exit: EXIT.working, hint: `skymote wait ${short(id)}`, data: { session: id } });
    await new Promise((r) => setTimeout(r, Math.min(pause, Math.max(0, left()))));
  }
}

/** One file without Node and without the source of the Workers, as scripts/build.ts makes it. */
const STANDALONE = import.meta.dirname.startsWith("/$bunfs");
const terminal = () => !json && process.stdin.isTTY === true && process.stdout.isTTY === true;
/** The program for `chat`. The package brings it along; a checkout takes the one that is installed. */
function client(): string | undefined {
  const own = process.env["SKYMOTE_ACP_CLI"]; if (own) return own;
  if (STANDALONE) return path.join(path.dirname(realpathSync(process.execPath)), "acp-cli");
  return (process.env["PATH"] ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, "acp-cli")).find((file) => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } });
}
async function chat(resume: string[]) {
  if (!terminal()) throw usage("`chat` needs a terminal", "For programs: skymote ask <prompt> --json");
  const program = client(), url = address(); if (!program) throw new Problem("no_client", "acp-cli is not installed", { hint: "See https://github.com/dravengarden/acp-cli, or use `skymote ask`" });
  await api("GET", "/status"); // Says what to do if this machine has no access.
  // The token goes through the environment, because other users can see arguments.
  const child = spawn(program, ["connect", `${url.replace(/^http/, "ws")}/acp`, "--name", "Skymote", "--token-env", "SKYMOTE_TOKEN", ...resume], { stdio: "inherit", env: { ...process.env, SKYMOTE_TOKEN: setting("token") } });
  // It restores the terminal, so it has to end first.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  process.exitCode = await new Promise<number>((done, failed) => { child.once("error", (error) => failed(new Problem("no_client", `acp-cli cannot be started: ${error.message}`))); child.once("exit", (code) => done(code ?? EXIT.failed)); });
}

/** What Wrangler can do, with the source this command belongs to. Loaded only here, so that the other commands start without it. */
async function deployment() {
  if (STANDALONE) throw new Problem("needs_source", "This needs the source of Skymote, which the downloaded program does not have", { hint: "See https://github.com/dravengarden/skymote/blob/main/docs/deploy.md#the-command" });
  const [{ apply }, { Wrangler }, { readDirectory, RESERVED }, { addMachine }] = await Promise.all([import("../src/apply/apply.ts"), import("../src/apply/cloud.ts"), import("../src/apply/directory.ts"), import("../src/apply/enroll.ts")]);
  const root = path.resolve(import.meta.dirname, "../../..");
  return { apply, readDirectory, RESERVED, addMachine, root, wrangler: (profile: string | undefined) => new Wrangler(root, profile) };
}

/** Does it, and returns what a program gets. People have been told by then. */
async function run(command: string, arg: string): Promise<unknown> {
  switch (command) {
    case "chat": {
      if (values.session && values.resume) throw usage("Use either --session or --resume");
      return chat(values.session ? ["--resume", await find(values.session)] : values.resume ? ["--resume"] : []);
    }
    case "ask": {
      const text = arg === "-" ? await stdin() : arg;
      if (!text.trim()) throw usage("The prompt is empty");
      let id, last = 0;
      if (values.session) { id = await find(values.session); last = (await api<Page>("GET", `/sessions/${id}`)).entries.at(-1)?.id ?? 0; await api("POST", `/sessions/${id}`, { text }); }
      else { ({ id } = await api<{ id: string }>("POST", "/sessions", { text })); if (!json) note(`session ${short(id)}`); }
      return values["no-wait"] ? { session: id } : follow(id, last);
    }
    case "wait": return follow(await find(arg));
    case "list": {
      const page = await api<{ sessions: SessionInfo[]; next?: string }>("GET", `/sessions${values.after ? `?after=${encodeURIComponent(values.after)}` : ""}`);
      for (const s of page.sessions) say(`${short(s.id)}  ${date(s.updatedAt)}  ${s.pinned ? "*" : " "} ${s.title}`);
      if (!page.sessions.length) say("There are no sessions."); if (page.next) say(`More: skymote list --after ${page.next}`);
      return page;
    }
    case "show": {
      const id = await find(arg), { entries, busy, end } = await pages(id, () => false);
      if (!json) { for (const e of entries) if (e.role === "user") say(`\n# ${e.text}\n`); else print(e); if (busy) note("It is still working."); }
      return { session: id, busy, end: end ?? null, entries };
    }
    case "stop": { const id = await find(arg); await api("POST", `/sessions/${id}/abort`); return { session: id }; }
    case "pin": case "unpin": { const id = await find(arg); await api("PATCH", `/sessions/${id}`, { pinned: command === "pin" }); return { session: id, pinned: command === "pin" }; }
    case "rm": { const id = await find(arg); await sure(`Delete session ${short(id)} with everything in it?`); await api("DELETE", `/sessions/${id}`); say(`Deleted ${short(id)}.`); return { session: id, deleted: true }; }
    case "status": {
      const s = await api<{ user: string; machine: string | null; expiresAt: number | null; release: string | null; model: string; budgets: Use[] }>("GET", "/status");
      say(`${address()}\n${s.user} on ${s.machine ? `${s.machine}, until ${date(s.expiresAt)}` : "a machine without a token of its own (OWNER_TOKEN)"}\nrelease ${s.release ?? "unknown"}, ${s.model}\n${dollars(s.budgets)}`);
      return { url: address(), ...s };
    }
    case "machines": {
      const all = await api<{ machines: { name: string; createdAt: number; expiresAt: number; usedAt: number | null; current: boolean }[]; ownerToken: { usedAt: number | null } | null }>("GET", "/machines");
      for (const m of all.machines) say(`${m.current ? "*" : " "} ${m.name.padEnd(20)} until ${date(m.expiresAt)}, last used ${date(m.usedAt)}`);
      if (!all.machines.length) say("No machine has a token of its own."); if (all.ownerToken) say(`  OWNER_TOKEN, shared, last used ${date(all.ownerToken.usedAt)}`);
      return all;
    }
    case "machines add": {
      if (Boolean(values.save) === Boolean(values.print)) throw usage("Where should the token go?", "Use either --save for this machine, or --print to pipe it to another one");
      const { addMachine, readDirectory, wrangler } = await deployment(), { settings } = readDirectory(values.directory ?? "."), url = address(values.url);
      const { token, expiresAt } = await addMachine(wrangler(settings.cloudflare.profile), { worker: settings.name, url, user: settings.access.users[0]!.name, name: arg }, note);
      if (values.save) { store(token, url); say(`This machine is ${arg} until ${date(expiresAt)}.`); }
      else { say(token); if (!json) note(`${arg} has access until ${date(expiresAt)}. This token is not shown again.`); }
      return { name: arg, url, expiresAt, ...(values.print ? { token } : { saved: true }) };
    }
    case "machines revoke": await sure(`End the access of ${arg}?`); await api("DELETE", `/machines/${encodeURIComponent(arg)}`); say(`${arg} has no access any more.`); return { name: arg, revoked: true };
    case "login": {
      if (process.stdin.isTTY) note("Paste the token, then press Enter and Ctrl-D.");
      const token = await stdin(), url = address(values.url);
      if (!TOKEN.test(token)) throw usage("What came from stdin is not a token of a machine", "See `skymote help machines add`");
      const s = await api<{ machine: string; expiresAt: number }>("GET", "/status", undefined, { url, token });
      store(token, url); say(`This machine is ${s.machine} until ${date(s.expiresAt)}.`);
      return { name: s.machine, url, expiresAt: s.expiresAt, saved: true };
    }
    case "secrets": case "secrets set": case "secrets rm": {
      const { readDirectory, wrangler, RESERVED } = await deployment(), { settings } = readDirectory(values.directory ?? "."), cloud = wrangler(settings.cloudflare.profile), worker = settings.name, names = settings.secrets ?? [];
      // Wrangler would create a Worker without a program.
      if (!await cloud.live(worker)) throw new Problem("not_deployed", `${worker} is not deployed yet`, { hint: "Run `skymote apply` first" });
      if (command === "secrets") {
        const set = await cloud.secrets(worker), secrets = names.map((name) => ({ name, set: set.includes(name) }));
        say(secrets.map((s) => `${s.set ? "set    " : "missing"}  ${s.name}`).join("\n") || "skymote.jsonc names no secrets."); return { secrets };
      }
      if (command === "secrets rm") {
        if (RESERVED.has(arg) || arg.startsWith("ENROLL_")) throw usage(`${arg} belongs to Skymote`);
        if (!(await cloud.secrets(worker)).includes(arg)) throw new Problem("not_found", `${worker} has no secret ${arg}`);
        await sure(`Delete the value of ${arg}?`); await cloud.removeSecret(worker, arg); say(`${arg} has no value any more.`); return { name: arg, set: false };
      }
      if (!names.includes(arg)) throw usage(`${arg} is not in \`secrets\` of skymote.jsonc`, names.length ? `It has ${names.join(", ")}` : "Add it there first, and deploy");
      if (process.stdin.isTTY) note("Paste the value, then press Enter and Ctrl-D.");
      const value = await stdin(); if (!value) throw usage("Nothing came from stdin");
      await cloud.putSecret(worker, arg, value); say(`${arg} has a value.`); return { name: arg, set: true };
    }
    case "apply": {
      const { apply, root, wrangler } = await deployment();
      return apply(arg, root, ({ settings }) => wrangler(settings.cloudflare.profile), { say: json ? note : say, ask: question }, { dryRun: values["dry-run"] === true, yes: values.yes === true, plan: values.plan, allowAccessChange: values["allow-access-change"] === true });
    }
    default: throw new Error(command);
  }
}

let values: { -readonly [K in Option]?: (typeof OPTIONS)[K]["type"] extends "string" ? string : boolean } = {};
try {
  const parsed = (() => { try { return parseArgs({ allowPositionals: true, options: OPTIONS }); } catch (error) { throw usage((error as Error).message); } })();
  values = parsed.values;
  const words = parsed.positionals, two = words.slice(0, 2).join(" "), command = two in COMMANDS && words.length > 1 ? two : words[0] ?? (!values.help && terminal() && client() && setting("url") && setting("token") ? "chat" : "help"), args = words.slice(command.split(" ").length);
  if (!Object.hasOwn(COMMANDS, command)) throw usage(`There is no command \`${command}\``, `To give Skymote a task: skymote ask ${JSON.stringify(words.join(" "))}`);
  if (values.version && !words.length) console.log(json ? JSON.stringify({ version: about.version }) : `skymote ${about.version}`);
  else if (command === "help" || values.help) {
    const about = command === "help" ? args.join(" ") : command;
    if (about && !Object.hasOwn(COMMANDS, about)) throw usage(`There is no command \`${about}\``);
    const text = help(about || undefined); console.log(json ? JSON.stringify(text) : text);
  } else {
    const { min, max, options } = COMMANDS[command]!;
    if (args.length < min || args.length > max) throw usage(`Use: ${synopsis(command)}`, max === 1 && args.length > 1 ? "Put quotes around text with spaces" : `See \`skymote help ${command}\``);
    for (const name of Object.keys(values) as Option[]) if (name !== "json" && !options.includes(name)) throw usage(`\`${command}\` has no --${name}`, `See \`skymote help ${command}\``);
    if (values.timeout !== undefined && !(Number(values.timeout) >= 0)) throw usage("--timeout is a number of seconds");
    const result = await run(command, args[0] ?? "");
    if (json) console.log(JSON.stringify(result));
  }
} catch (error) {
  const problem = error instanceof Problem ? error : new Problem("failed", error instanceof Error ? error.message : String(error));
  process.exitCode = problem.exit;
  if (json) console.log(JSON.stringify({ error: { code: problem.code, message: problem.message, ...(problem.hint ? { hint: problem.hint } : {}) }, ...problem.data }));
  else { console.error(plain(problem.message)); if (problem.hint) note(problem.hint); }
}

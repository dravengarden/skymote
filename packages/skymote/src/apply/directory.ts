import { settings as hostTools, type HostTools } from "../connections/definitions.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { bindingsOf, SIZES, type Size } from "../pool-setting.ts";
import { Problem } from "../problem.ts";
import { PROTOCOLS, type ProviderSetting } from "../provider-setting.ts";
import { type Host } from "../host.ts";
import { checkBudgets, checkPrice, type Budget, type Price } from "../budget.ts";

/** One place for sandboxes: a runner on a machine through Workers VPC, or Cloudflare Containers. */
export type Place = { readonly name: string; readonly about?: string; readonly max?: number } & ({ readonly vpcService: string; readonly audience: string } | { readonly container: Size; readonly downloads: boolean });
/** Something in the Cloudflare account: a D1 database, a KV namespace, an R2 bucket, or another Worker. */
export type Binding = { readonly d1: string } | { readonly kv: string } | { readonly r2: string } | { readonly worker: string; readonly entrypoint?: string };
/** The settings of a deployment, as `skymote.jsonc` has them. */
export interface Settings {
  /** Of the Worker. The names of the script Worker and of the bucket begin with it. */
  readonly name: string;
  readonly cloudflare: { readonly profile?: string };
  readonly model: { readonly id: string; readonly price: Price; /** Without it the model is on Workers AI. */ readonly provider?: ProviderSetting };
  /** What the functions of `agent.ts` can use, by the name they have in `env`. */
  readonly bindings?: Readonly<Record<string, Binding>>;
  /** The names of secrets. Their values are never here. */
  readonly secrets?: readonly string[];
  readonly budgets: readonly Budget[];
  /** Where sandboxes can be, in the order of the file. Without it, or with `false`, there are none. */
  readonly sandboxes?: readonly Place[] | false;
  readonly sessions?: { /** How long a session is kept after its last use. */ readonly keepDays: number };
  readonly hostTools?: HostTools;
  readonly access: { /** How long the token of a machine lasts. */ readonly tokenDays: number; readonly users: readonly { readonly name: string }[]; /** Services that let users in and say what they may spend. */ readonly hosts?: readonly Host[] };
}
/** The files of the skills by their path below `skills/`. They are read once, so that what is uploaded is what was shown. */
export type Files = ReadonlyMap<string, { readonly data: Uint8Array; readonly sha256: string }>;
export interface Directory { readonly settings: Settings; readonly instructions: string; readonly skills: Files; /** The path of `agent.ts`, if there is one. */ readonly agent?: string }

/** As much as `sandbox_install_skill` takes. */
const MAX_SKILL_FILES = 100, MAX_SKILL_BYTES = 2 * 1024 * 1024;
const MAX_INSTRUCTIONS = 20_000;

export const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
/** JSON with sorted keys, so that equal values have equal texts. */
export const canonical = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);

/** JSON with comments and trailing commas. */
export function parseJsonc(text: string): unknown {
  const plain = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (part) => (part.startsWith('"') ? part : " "));
  return JSON.parse(plain.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (part) => (part.startsWith('"') ? part : "")));
}

/** An object with these fields and no others. A misspelled setting must not be ignored. */
function fields(value: unknown, where: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where} is not an object`);
  for (const key of required) if (!(key in value)) throw new Error(`${where} has no \`${key}\``);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) throw new Error(`${where} has an unknown field \`${key}\``);
  return value as Record<string, unknown>;
}
function text(value: unknown, where: string, form: RegExp): string {
  if (typeof value !== "string" || !form.test(value)) throw new Error(`${where} is not valid: ${JSON.stringify(value)}`);
  return value;
}

function days(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 3650) throw new Error(`${where} is a whole number from 1 to 3650`);
  return value;
}

/** Part of the names of objects, where `/` and `~` separate. */
const USER = /^[a-z0-9][a-z0-9_-]{0,31}$/;
function checkHosts(value: unknown, known: readonly string[]): Host[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("`access.hosts` is a list. Leave it out if there is none");
  const hosts = value.map((one) => {
    const { name, keys, users } = fields(one, "A host", ["name", "keys", "users"]);
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > 2) throw new Error("A host has one key, or two while they are changed");
    if (!Array.isArray(users) || users.length === 0) throw new Error("A host has at least one user");
    for (const user of users) if (!known.includes(user)) throw new Error(`The user ${JSON.stringify(user)} of a host is not in \`access.users\``);
    // 32 bytes: 43 characters, of which the last has two bits that must be 0.
    return { name: text(name, "The name of a host", USER), keys: keys.map((key) => text(key, "The Ed25519 public key of a host", /^[\w-]{42}[AEIMQUYcgkosw048]$/)), users: users as string[] };
  });
  if (new Set(hosts.map((h) => h.name)).size !== hosts.length) throw new Error("Two hosts have the same name");
  return hosts;
}

function checkPlaces(value: unknown): Place[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("`sandboxes` is an object of places, or false");
  const places = Object.entries(value).map(([name, one]): Place => {
    const where = `\`sandboxes.${name}\``;
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error(`${where}: a name has a-z, 0-9 and -, and begins with a letter`);
    const container = one !== null && typeof one === "object" && "container" in one;
    const all = fields(one, where, container ? ["container"] : ["vpcService", "audience"], container ? ["downloads", "about", "max"] : ["about", "max"]), { about, max, downloads = false } = all;
    if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > 20)) throw new Error(`${where}: \`max\` is a whole number from 1 to 20, for each session`);
    const both = { name, ...(about === undefined ? {} : { about: text(about, `\`about\` of ${where}`, /^\S[^\n]{0,599}$/) }), ...(max === undefined ? {} : { max }) };
    if (!container) return { ...both, vpcService: text(all["vpcService"], `\`vpcService\` of ${where}`, /^[0-9a-f-]{36}$/), audience: text(all["audience"], `\`audience\` of ${where}`, /^[\w.:/-]+$/) };
    if (typeof all["container"] !== "string" || !Object.hasOwn(SIZES, all["container"])) throw new Error(`${where}: \`container\` is one of ${Object.keys(SIZES).join(", ")}`);
    if (typeof downloads !== "boolean") throw new Error(`${where}: \`downloads\` is true or false`);
    return { ...both, container: all["container"] as Size, downloads };
  });
  if (places.length < 1 || places.length > 8) throw new Error("`sandboxes` has 1 to 8 places. Leave it out, or say false, for none");
  // `a` with its token must not be the machine `a-token`.
  const names = places.flatMap((p) => ("vpcService" in p ? Object.values(bindingsOf(p.name)) : []));
  if (new Set(names).size !== names.length) throw new Error("The names of two places in `sandboxes` are too similar");
  return places;
}

/** Names in `env` that are Skymote's own. A test compares them with `env.ts`. */
export const RESERVED: ReadonlySet<string> = new Set(["SESSION", "DIRECTORY", "CONNECTION", "ACCESS", "TREASURY", "SCRIPT", "AI", "SKILLS", "BOX", "MODEL", "PROVIDER", "PRICE", "BUDGETS", "OWNER", "RELEASE", "HOST_TOOLS", "HOSTS", "SANDBOXES", "KEEP_DAYS", "TOKEN_DAYS", "OWNER_TOKEN"]);
function envName(name: unknown, where: string): string {
  const ok = text(name, where, /^[A-Z][A-Z0-9_]{0,63}$/);
  if (RESERVED.has(ok) || /^(RUNNER|ENROLL|SKYMOTE|CLOUDFLARE|WRANGLER)_/.test(ok)) throw new Error(`${where} cannot be ${ok}, which belongs to Skymote`);
  return ok;
}
function checkSecrets(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 50) throw new Error("`secrets` is a list of names, at most 50. Their values are set with `skymote secrets set`");
  const names = value.map((name) => envName(name, "A name in `secrets`"));
  if (new Set(names).size !== names.length) throw new Error("A name is twice in `secrets`");
  return names;
}
function checkBindings(value: unknown, secrets: readonly string[]): Record<string, Binding> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("`bindings` is an object of names");
  return Object.fromEntries(Object.entries(value).map(([name, one]): [string, Binding] => {
    const where = `\`bindings.${name}\``; envName(name, "A name in `bindings`");
    if (secrets.includes(name)) throw new Error(`${name} is in \`bindings\` and in \`secrets\``);
    const all = fields(one, where, [], ["d1", "kv", "r2", "worker", "entrypoint"]), kinds = Object.keys(all).filter((key) => key !== "entrypoint"), kind = kinds[0];
    if (kinds.length !== 1 || (kind !== "worker" && "entrypoint" in all)) throw new Error(`${where} has exactly one of d1, kv, r2 and worker, and \`entrypoint\` only with a worker`);
    if (kind === "d1") return [name, { d1: text(all["d1"], `The id of the database in ${where}`, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/) }];
    if (kind === "kv") return [name, { kv: text(all["kv"], `The id of the namespace in ${where}`, /^[0-9a-f]{32}$/) }];
    if (kind === "r2") return [name, { r2: text(all["r2"], `The bucket in ${where}`, /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/) }];
    return [name, { worker: text(all["worker"], `The Worker in ${where}`, /^[a-z0-9_-]{1,63}$/), ...(all["entrypoint"] === undefined ? {} : { entrypoint: text(all["entrypoint"], `\`entrypoint\` of ${where}`, /^[A-Za-z_$][\w$]*$/) }) }];
  }));
}
function checkProvider(value: unknown, secrets: readonly string[]): ProviderSetting {
  const { api, url, secret, context, reasoning = false } = fields(value, "`model.provider`", ["api", "url", "secret", "context"], ["reasoning"]);
  if (!PROTOCOLS.includes(api as never)) throw new Error(`\`model.provider.api\` is one of ${PROTOCOLS.join(", ")}`);
  const at = typeof url === "string" && URL.canParse(url) ? new URL(url) : undefined;
  if (at?.protocol !== "https:" || at.username || at.password || at.search || at.hash) throw new Error("`model.provider.url` is an https address without a name, a password or a query");
  if (typeof secret !== "string" || !secrets.includes(secret)) throw new Error("`model.provider.secret` is a name from `secrets`");
  if (typeof context !== "number" || !Number.isInteger(context) || context < 8000 || context > 1e8) throw new Error("`model.provider.context` is how many tokens the model can read, at least 8000");
  if (typeof reasoning !== "boolean") throw new Error("`model.provider.reasoning` is true or false");
  return { api: api as ProviderSetting["api"], url: (url as string).replace(/\/+$/, ""), secret, context, reasoning };
}

export function checkSettings(value: unknown): Settings {
  if (value !== null && typeof value === "object" && "sandbox" in value) throw new Error("`sandbox` is called `sandboxes` now and has a name for each place: \"sandboxes\": { \"my-machine\": { \"vpcService\": ..., \"audience\": ... } }, or false");
  const all = fields(value, "skymote.jsonc", ["name", "model", "budgets", "access"], ["cloudflare", "sandboxes", "sessions", "hostTools", "bindings", "secrets"]);
  const cloudflare = fields(all["cloudflare"] ?? {}, "`cloudflare`", [], ["profile"]);
  const model = fields(all["model"], "`model`", ["id", "price"], ["provider"]);
  fields(model["price"], "`model.price`", ["input", "cached", "output"], ["cacheWrite"]);
  const secrets = all["secrets"] === undefined ? undefined : checkSecrets(all["secrets"]), bindings = all["bindings"] === undefined ? undefined : checkBindings(all["bindings"], secrets ?? []);
  const provider = model["provider"] === undefined ? undefined : checkProvider(model["provider"], secrets ?? []);
  checkBudgets(all["budgets"]);
  for (const budget of all["budgets"] as unknown[]) fields(budget, "A budget", ["window", "usd"]);
  const sandboxes = all["sandboxes"] === undefined ? undefined : all["sandboxes"] !== false && checkPlaces(all["sandboxes"]);
  const sessions = all["sessions"] === undefined ? undefined : fields(all["sessions"], "`sessions`", ["keepDays"]);
  const { users, tokenDays = 90, hosts } = fields(all["access"], "`access`", ["users"], ["tokenDays", "hosts"]);
  const keepDays = sessions && days(sessions["keepDays"], "`sessions.keepDays`");
  if (!Array.isArray(users) || users.length !== 1) throw new Error("`access.users` has exactly one user for now");
  const named = users.map((user) => ({ name: text(fields(user, "A user", ["name"])["name"], "The name of a user", USER) }));
  const checked = hosts === undefined ? undefined : checkHosts(hosts, named.map((u) => u.name));
  return {
    name: text(all["name"], "`name`", /^[a-z][a-z0-9-]{0,39}$/),
    cloudflare: cloudflare["profile"] === undefined ? {} : { profile: text(cloudflare["profile"], "`cloudflare.profile`", /^[\w.-]+$/) },
    model: { id: text(model["id"], provider ? "`model.id`" : "`model.id` of a model on Workers AI", provider ? /^\S{1,200}$/ : /^@\S+$/), price: checkPrice(model["price"]), ...(provider ? { provider } : {}) },
    ...(bindings ? { bindings } : {}), ...(secrets ? { secrets } : {}),
    budgets: all["budgets"] as Budget[],
    ...(sandboxes === undefined ? {} : { sandboxes }),
    ...(keepDays === undefined ? {} : { sessions: { keepDays } }),
    access: { tokenDays: days(tokenDays, "`access.tokenDays`"), users: named, ...(!checked ? {} : { hosts: checked }) },
    ...(all["hostTools"] === undefined ? {} : { hostTools: hostTools(all["hostTools"], checked?.map(h => h.name) ?? []) }),
  };
}

/** All files below a directory. Links could lead out of it, and hidden files are often secrets, so neither is taken. */
function walk(root: string, below = ""): string[] {
  return readdirSync(path.join(root, below), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((entry) => {
    const at = below ? `${below}/${entry.name}` : entry.name;
    if (entry.name.startsWith(".")) throw new Error(`skills/${at} is hidden. Remove it`);
    if (/[^\w.@+ -]/.test(entry.name)) throw new Error(`skills/${at} has unusual characters in its name`);
    if (entry.isDirectory()) return walk(root, at);
    if (!entry.isFile()) throw new Error(`skills/${at} is not a normal file`);
    return [at];
  });
}
function readSkills(root: string): Files {
  const files = new Map<string, { data: Buffer; sha256: string }>();
  if (!existsSync(root)) return files;
  if (!lstatSync(root).isDirectory()) throw new Error("skills is not a directory");
  const size = new Map<string, { files: number; bytes: number }>();
  for (const at of walk(root)) {
    const [skill, ...rest] = at.split("/") as [string, ...string[]];
    if (!rest.length) throw new Error(`skills/${at} belongs to no skill. A skill is a directory with a SKILL.md`);
    const data = readFileSync(path.join(root, at)), so = size.get(skill) ?? { files: 0, bytes: 0 };
    size.set(skill, { files: so.files + 1, bytes: so.bytes + data.length });
    files.set(at, { data, sha256: sha256(data) });
  }
  for (const [skill, { files: count, bytes }] of size) {
    if (!files.has(`${skill}/SKILL.md`)) throw new Error(`skills/${skill} has no SKILL.md`);
    if (count > MAX_SKILL_FILES || bytes > MAX_SKILL_BYTES) throw new Error(`skills/${skill} has more than ${MAX_SKILL_FILES} files or 2 MiB`);
    const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(files.get(`${skill}/SKILL.md`)!.data.toString("utf8"))?.[1] ?? "";
    if (/^name:\s*["']?([^"'\r\n]*?)["']?\s*$/m.exec(head)?.[1] !== skill || !/^description:\s*\S/m.test(head)) throw new Error(`skills/${skill}/SKILL.md must begin with \`name: ${skill}\` and a \`description\` between two lines \`---\``);
  }
  return files;
}

/** Read and check everything, before anything is changed anywhere. */
export function readDirectory(root: string): Directory {
  try { return read(root); } catch (error) { throw new Problem("directory_invalid", error instanceof Error ? error.message : String(error), { hint: `Correct ${path.resolve(root)}` }); }
}
function read(root: string): Directory {
  const known = ["skymote.jsonc", "instructions.md", "skills"], settings = path.join(root, "skymote.jsonc");
  if (!existsSync(settings)) throw new Error(`${root} has no skymote.jsonc`);
  // A README and the like do no harm. Something that looks like a setting must not be ignored silently.
  const agent = path.join(root, "agent.ts"), code = existsSync(agent);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const { name } = entry;
    if (known.includes(name) || /^(README|AGENTS|CLAUDE)\.md$|^\./.test(name)) continue;
    // Beside `agent.ts` there is what it imports.
    if (code && (/\.(ts|js|mjs|json)$|^(pnpm-lock\.yaml|yarn\.lock|bun\.lock|LICENSE)$/.test(name) || statSync(path.join(root, name)).isDirectory())) continue;
    throw new Error(/\.ts$/.test(name) ? `${name} is not used without an agent.ts` : `${name} is not part of a Skymote directory`);
  }
  let value: unknown;
  try { value = parseJsonc(readFileSync(settings, "utf8")); } catch (error) { throw new Error(`skymote.jsonc is not valid JSON: ${(error as Error).message}`); }
  const instructions = path.join(root, "instructions.md"), said = existsSync(instructions) ? readFileSync(instructions, "utf8").trim() : "";
  if (said.length > MAX_INSTRUCTIONS) throw new Error(`instructions.md has more than ${MAX_INSTRUCTIONS} characters`);
  return { settings: checkSettings(value), instructions: said, skills: readSkills(path.join(root, "skills")), ...(code ? { agent: realpathSync(agent) } : {}) };
}

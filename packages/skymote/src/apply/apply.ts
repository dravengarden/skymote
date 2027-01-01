import { readFileSync } from "node:fs";
import path from "node:path";
import type { Cloud, Live, WorkerConfig, Program } from "./cloud.ts";
import { bindingsOf, type PoolSetting } from "../pool-setting.ts";
import { EXIT, Problem } from "../problem.ts";
import { canonical, parseJsonc, readDirectory, sha256, type Directory } from "./directory.ts";

/** What a release consists of. It is stored beside its skills, last of all, and never changed. */
interface Manifest { readonly version: 1; readonly settings: unknown; readonly instructions: string; readonly skills: Readonly<Record<string, string>>; readonly worker: string; readonly script: string }
/** With `plan`, only what was shown under this name is deployed. */
export interface Options { readonly dryRun?: boolean; readonly yes?: boolean; readonly plan?: string | undefined; readonly allowAccessChange?: boolean }
export interface Terminal { say(text: string): void; /** `undefined` if nobody can be asked. */ ask(question: string): Promise<boolean | undefined> }
/** One difference. `access` is set if it is about who gets in. */
export interface Change { readonly what: string; readonly access: boolean; readonly from?: unknown; readonly to?: unknown }
export interface Outcome {
  readonly status: "nothing" | "shown" | "declined" | "deployed";
  readonly name: string; /** The login of Wrangler, and with it the account. */ readonly profile: string | null; readonly release: string; readonly previous: string | null;
  /** Names exactly these changes of exactly this live version. */
  readonly plan: string; readonly changes: readonly Change[];
  /** Secrets that the settings name and that have no value yet. */
  readonly missingSecrets: readonly string[];
  readonly url?: string; readonly removed?: string;
  /** Until then the old version, or for a new Worker an error of Cloudflare, may still answer here and there. */
  readonly settlesInSeconds?: number;
}

const UPLOADS = 4;
const read = (file: string) => parseJsonc(readFileSync(file, "utf8")) as Record<string, unknown>;
const manifestOf = (release: string) => `releases/${release}/manifest.json`;

/** The configurations of both Workers, still without the release and the name of the script Worker. */
export function workers(root: string, { settings, agent }: Directory): { main: WorkerConfig; script: WorkerConfig } {
  const load = (name: string) => {
    const { $schema: _, ...config } = read(path.join(root, "packages", name, "wrangler.jsonc"));
    return { ...config, main: path.join(root, "packages", name, String(config["main"])) } as Record<string, unknown>;
  };
  const { model, budgets, access, name } = settings, pools = settings.sandboxes || [], own = Object.entries(settings.bindings ?? {}), runners = pools.flatMap((p) => ("vpcService" in p ? [{ ...p, ...bindingsOf(p.name) }] : []));
  const places = pools.map((p): PoolSetting => { if (!("vpcService" in p)) return p; const { vpcService: _, audience: _a, ...rest } = p; return { ...rest, runner: true }; });
  return {
    script: { ...load("script-worker"), name: `${name}-script` },
    main: { ...load("skymote"), name,
      vars: { SANDBOXES: places.length ? places : "off", ...(settings.sessions && { KEEP_DAYS: settings.sessions.keepDays }), ...(settings.hostTools && { HOST_TOOLS: settings.hostTools }), OWNER: access.users[0]!.name, MODEL: model.id, PRICE: model.price, ...(model.provider && { PROVIDER: model.provider }), BUDGETS: budgets, TOKEN_DAYS: access.tokenDays, ...(access.hosts ? { HOSTS: access.hosts } : {}) },
      r2_buckets: [{ binding: "SKILLS", bucket_name: `${name}-skills` }, ...own.flatMap(([binding, b]) => ("r2" in b ? [{ binding, bucket_name: b.r2 }] : []))],
      d1_databases: own.flatMap(([binding, b]) => ("d1" in b ? [{ binding, database_id: b.d1 }] : [])),
      kv_namespaces: own.flatMap(([binding, b]) => ("kv" in b ? [{ binding, id: b.kv }] : [])),
      services: own.flatMap(([binding, b]) => ("worker" in b ? [{ binding, service: b.worker, ...(b.entrypoint ? { entrypoint: b.entrypoint } : {}) }] : [])),
      // Only this Worker's identity is accepted by the runner at the other end.
      ...(runners.length ? { vpc_services: runners.map((r) => ({ binding: r.service, service_id: r.vpcService })), oidc_tokens: runners.map((r) => ({ binding: r.token, audience: r.audience })) } : {}),
      ...(pools.some((p) => "container" in p) ? { containers: [{ class_name: "Box", scheduling_policy: "durable_object" }] } : {}),
      // The names that `agent.ts` imports, and the agent itself. Without one the Worker finds its own.
      ...(agent === undefined ? {} : { alias: { "skymote/agent": agent, "skymote/sandbox": path.join(root, "packages/skymote/src/tools.ts"), skymote: path.join(root, "packages/skymote/src/sdk.ts") } }),
      define: { SKYMOTE_INSTRUCTIONS: JSON.stringify(PLACE) } },
  };
}
/** Where the instructions go in the program. They are compared apart, so it is built without them. */
const PLACE = "@@ SKYMOTE INSTRUCTIONS @@";
function instruct({ digest, files }: Program, instructions: string): Program {
  const parts = Buffer.from(files.get("index.js")!).toString("utf8").split(JSON.stringify(PLACE));
  if (parts.length < 2) throw new Error("The program has no place for the instructions");
  return { digest, files: new Map([...files, ["index.js", Buffer.from(parts.join(JSON.stringify(instructions)))]]) };
}
function complete(main: WorkerConfig, script: string, release: string): WorkerConfig {
  const { bindings } = main["durable_objects"] as { bindings: object[] };
  return { ...main, vars: { ...(main["vars"] as object), RELEASE: release }, durable_objects: { bindings: [...bindings, { name: "SCRIPT", class_name: "CodemodeSandbox", script_name: script }] } };
}

/** What a configuration will look like in the answer about a deployed version, as far as it can be compared. */
function expected(config: WorkerConfig): Map<string, string> {
  const list = (key: string) => (config[key] ?? []) as Record<string, string>[], found = new Map<string, string>();
  const add = (name: string, type: string, value: unknown) => found.set(name, canonical({ type, value }));
  for (const [name, value] of Object.entries(config["vars"] as object)) add(name, typeof value === "string" ? "plain_text" : "json", value);
  for (const b of (config["durable_objects"] as { bindings: Record<string, string>[] }).bindings) add(b["name"]!, "durable_object_namespace", [b["class_name"], b["script_name"] ?? null]);
  for (const b of list("r2_buckets")) add(b["binding"]!, "r2_bucket", b["bucket_name"]);
  for (const b of list("d1_databases")) add(b["binding"]!, "d1", b["database_id"]);
  for (const b of list("kv_namespaces")) add(b["binding"]!, "kv_namespace", b["id"]);
  for (const b of list("services")) add(b["binding"]!, "service", b["entrypoint"] ? [b["service"], b["entrypoint"]] : b["service"]);
  for (const b of list("vpc_services")) add(b["binding"]!, "vpc_service", b["service_id"]);
  for (const b of list("oidc_tokens")) add(b["binding"]!, "oidc_token", b["audience"]);
  add((config["ai"] as { binding: string }).binding, "ai", null);
  return found;
}
function present({ bindings }: Live): Map<string, string> {
  const value = (b: Live["bindings"][number]): unknown => {
    switch (b.type) {
      case "plain_text": return b["text"];
      case "json": return b["json"];
      case "durable_object_namespace": return [b["class_name"], b["script_name"] ?? null];
      case "r2_bucket": return b["bucket_name"];
      case "d1": return b["database_id"] ?? b["id"];
      case "kv_namespace": return b["namespace_id"];
      case "service": return b["entrypoint"] ? [b["service"], b["entrypoint"]] : b["service"];
      case "vpc_service": return b["service_id"];
      case "oidc_token": return b["audience"];
      case "ai": return null;
      default: { const { name: _, type: _t, ...rest } = b; return rest; } // not ours, so it is shown as removed
    }
  };
  return new Map(bindings.filter((b) => b.type !== "secret_text").map((b) => [b.name, canonical({ type: b.type, value: value(b) })]));
}
const variable = (live: Live | undefined, name: string) => { const text = live?.bindings.find((b) => b.name === name && b.type === "plain_text")?.["text"]; return typeof text === "string" ? text : undefined; };

/** The differences of two sets of values in canonical form. Without `values` only the names are told. */
function compare(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, { prefix = "", values = true, access = [] }: { prefix?: string; values?: boolean; access?: readonly string[] } = {}): Change[] {
  // `true` stands for something that has no value to show.
  const show = (text: string) => { if (!values) return true; const v = JSON.parse(text) as { value?: unknown } | null; return (v !== null && typeof v === "object" && "value" in v ? v.value : v) ?? true; };
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((key) => {
    const old = before.get(key), now = after.get(key);
    return old === now ? [] : [{ what: prefix + key, access: access.includes(key), ...(old === undefined ? {} : { from: show(old) }), ...(now === undefined ? {} : { to: show(now) }) }];
  });
}
function line({ what, from, to }: Change): string {
  const value = (v: unknown) => (v === true ? "" : `: ${typeof v === "string" ? v : canonical(v)}`);
  if (from === undefined) return `  + ${what}${value(to)}`;
  if (to === undefined) return `  - ${what}${value(from)}`;
  return value(from) === value(to) ? `  ~ ${what}` : `  ~ ${what}${value(from)}\n    → ${what}${value(to)}`;
}
/** Settings of the Worker that are not bindings. */
const runtimeOf = (r: Readonly<Record<string, unknown>>) => new Map(["compatibility_date", "compatibility_flags", "limits"].map((key) => [key, canonical(r[key] ?? null)]));

/** Fails if this version of Skymote does not know what the deployed one did to the stored objects. */
function checkMigrations(main: WorkerConfig, live: Live) {
  const tags = (main["migrations"] as { tag: string }[]).map((m) => m.tag), tag = live.runtime["migration_tag"];
  if (tag != null && !tags.includes(String(tag))) throw new Problem("newer_deployed", `The deployed Worker has the objects of a newer Skymote (${String(tag)})`, { hint: "Use that version of Skymote or a later one" });
}

/** Make the deployment what the directory says. `root` is where the workspace of Skymote is. */
export async function apply(at: string, root: string, connect: (directory: Directory) => Cloud, terminal: Terminal, options: Options = {}): Promise<Outcome> {
  const directory = readDirectory(at), { settings, skills } = directory, { name } = settings, cloud = connect(directory);
  const configs = workers(root, directory), bucket = `${name}-skills`;

  // Built once: what is shown here is what is deployed below.
  const [live, built, builtScript] = await Promise.all([cloud.live(name), cloud.build(configs.main, directory.agent === undefined ? [] : [path.dirname(directory.agent)]), cloud.build(configs.script)]);
  if (live) checkMigrations(configs.main, live);
  // The configuration belongs to the program: other limits are another version. What a directory sets is compared by itself.
  const versionOf = ({ main: _, name: _n, vars: _v, define: _d, alias: _a, r2_buckets: _r, d1_databases: _d1, kv_namespaces: _k, services: _s, ...config }: WorkerConfig, code: string) => sha256(canonical({ code, config }));
  const program = versionOf(configs.main, built.digest), programScript = versionOf(configs.script, builtScript.digest);
  // A script cannot go on in another version of its Worker, so another version is another Worker.
  const script = `${name}-script-${programScript.slice(0, 8)}`;
  const { cloudflare: _, ...kept } = settings;
  const manifest: Manifest = { version: 1, settings: kept, instructions: sha256(directory.instructions), skills: Object.fromEntries([...skills].map(([key, file]) => [key, file.sha256])), worker: program, script };
  const release = sha256(canonical(manifest)).slice(0, 32), config = complete(configs.main, script, release);

  const owner = variable(live, "OWNER");
  if (owner !== undefined && owner !== settings.access.users[0]!.name) throw new Problem("user_renamed", `The user is called ${owner}. With another name all sessions would be hidden`, { hint: `Set the name in access.users to ${owner}` });

  const hasBucket = await cloud.hasBucket(bucket), running = variable(live, "RELEASE");
  const last = running !== undefined && hasBucket ? await cloud.get(bucket, manifestOf(running)) : undefined, before = last === undefined ? undefined : JSON.parse(last) as Manifest;
  const wanted = expected(config), found = live ? present(live) : new Map<string, string>();
  wanted.delete("RELEASE"); found.delete("RELEASE");
  const changes: Change[] = [
    ...compare(found, wanted, { access: ["OWNER", "TOKEN_DAYS", "HOSTS", "HOST_TOOLS"] }),
    ...compare(live ? runtimeOf(live.runtime) : new Map(), runtimeOf(configs.main)),
    ...compare(new Map(Object.entries(before?.skills ?? {})), new Map(Object.entries(manifest.skills)), { prefix: "skills/", values: false }),
    ...(before?.instructions === manifest.instructions ? [] : before || directory.instructions ? [{ what: "instructions.md", access: false, from: true, to: true }] : []),
    ...(before?.worker === program ? [] : [{ what: live && !before ? "the program (what is deployed is not known)" : "the program", access: false, ...(live ? { from: true } : {}), to: true }]),
  ];
  const has = new Set(live?.bindings.filter((b) => b.type === "secret_text").map((b) => b.name)), missingSecrets = (settings.secrets ?? []).filter((name) => !has.has(name));
  const plan = sha256(canonical({ profile: settings.cloudflare.profile ?? null, live: live?.id ?? null, release, changes })).slice(0, 12), outcome = { name, profile: settings.cloudflare.profile ?? null, release, previous: running ?? null, plan, changes, missingSecrets };
  if (missingSecrets.length) terminal.say(`Without a value${live ? "" : " until they are set after the deployment"}: ${missingSecrets.join(", ")}. Use \`skymote secrets set <name> -C ${at}\`.\n`);
  if (live && running === release && changes.length === 0) { terminal.say(`${name} is up to date (release ${release}).`); return { status: "nothing", ...outcome }; }

  const access = changes.filter((c) => c.access), others = changes.filter((c) => !c.access), lines = (list: Change[]) => list.map(line).join("\n");
  terminal.say(live ? `Changes of ${name}, from ${running === undefined ? "a version without a release" : `release ${running}`} to ${release}:` : `${name} will be created, with release ${release}:`);
  terminal.say(`With the login ${outcome.profile ?? "of Wrangler"}.`);
  if (access.length) terminal.say(`\nWho has access:\n${lines(access)}`);
  terminal.say(`\n${access.length ? "Everything else" : "Access stays as it is. Everything else"}:\n${others.length ? lines(others) : "  no difference"}\n`);
  if (options.dryRun) { terminal.say(`To deploy exactly this: skymote apply ${at} --plan ${plan}${access.length ? " --allow-access-change" : ""}`); return { status: "shown", ...outcome }; }
  if (options.plan !== undefined && options.plan !== plan) throw new Problem("plan_changed", `This is not plan ${options.plan} any more, but ${plan}. Nothing was changed`, { exit: EXIT.confirm, hint: "Look at the changes again, and use the new plan", data: outcome });

  const agree = async (question: string, already: boolean | undefined, message: string, hint: string) => {
    const answer = already || await terminal.ask(question);
    if (answer === undefined) throw new Problem("confirmation_needed", message, { exit: EXIT.confirm, hint, data: outcome });
    return answer;
  };
  if (access.length && !await agree("Change who has access?", options.allowAccessChange, "This changes who has access, and nobody can be asked here", "Show the owner the changes with `access`. If they agree, add --allow-access-change")) return { status: "declined", ...outcome };
  if (!await agree("Deploy this?", options.yes || options.plan !== undefined, "Nobody can be asked here", `If these changes are wanted, use --plan ${plan}`)) return { status: "declined", ...outcome };

  if (!hasBucket) await cloud.createBucket(bucket);
  if (await cloud.get(bucket, manifestOf(release)) === undefined) {
    const waiting = [...skills];
    terminal.say(`Uploading ${waiting.length} files of skills`);
    await Promise.all(Array.from({ length: UPLOADS }, async () => { for (let next; (next = waiting.shift()); ) await cloud.put(bucket, `releases/${release}/skills/${next[0]}`, next[1].data); }));
    // Last, because it says that the release is complete.
    await cloud.put(bucket, manifestOf(release), Buffer.from(canonical(manifest)));
  }
  const message = `skymote apply: release ${release}`;
  if (!await cloud.live(script)) { terminal.say(`Deploying ${script}`); await cloud.deploy({ ...configs.script, name: script }, builtScript, message); }
  if ((await cloud.live(name))?.id !== live?.id) throw new Problem("deployed_meanwhile", `Somebody else has deployed ${name} meanwhile. Nothing was switched`, { hint: "Run this again" });
  terminal.say(`Deploying ${name}`);
  const url = await cloud.deploy(config, instruct(built, directory.instructions), message);
  if (variable(await cloud.live(name), "RELEASE") !== release) throw new Problem("not_switched", `${name} was deployed, but does not say that it runs release ${release}`);
  const settlesInSeconds = live ? 10 : 45;
  terminal.say(`${name} runs release ${release}. It can take ${settlesInSeconds} seconds until it answers everywhere.`);

  // Nothing is stored in it. A session that is awake keeps the old program for some minutes, and its scripts fail until then.
  const scriptOf = (version: Live | undefined) => version?.bindings.find((b) => b.name === "SCRIPT")?.["script_name"], old = scriptOf(live), ours = new RegExp(`^${name}-script(-[0-9a-f]{8})?$`);
  let removed: string | undefined;
  if (typeof old === "string" && old !== script && ours.test(old)) try {
    // Somebody may have gone back to it meanwhile.
    if (scriptOf(await cloud.live(name)) !== old && await cloud.live(old)) { await cloud.remove(old); removed = old; terminal.say(`Deleted ${old}, which is not used any more.`); }
  } catch (error) { terminal.say(`${old} is not used any more, but could not be deleted: ${error instanceof Error ? error.message : String(error)}`); }
  return { status: "deployed", ...outcome, settlesInSeconds, ...(url ? { url } : {}), ...(removed ? { removed } : {}) };
}

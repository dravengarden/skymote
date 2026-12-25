import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Cloud, Live, WorkerConfig } from "./cloud.ts";
import { canonical, parseJsonc, readDirectory, sha256, type Directory } from "./directory.ts";

/** What a release consists of. It is stored beside its skills, last of all, and never changed. */
interface Manifest { readonly version: 1; readonly settings: unknown; readonly instructions: string; readonly skills: Readonly<Record<string, string>>; readonly worker: string; readonly script: string }
export interface Options { readonly dryRun?: boolean; readonly yes?: boolean; readonly allowAccessChange?: boolean; readonly secretsFile?: string | undefined }
export interface Terminal { say(text: string): void; /** `undefined` if nobody can be asked. */ ask(question: string): Promise<boolean | undefined> }
interface Change { readonly access: boolean; readonly text: string }

const UPLOADS = 4;
const read = (file: string) => parseJsonc(readFileSync(file, "utf8")) as Record<string, unknown>;
const manifestOf = (release: string) => `releases/${release}/manifest.json`;

/** The configurations of both Workers, still without the release and the name of the script Worker. */
function workers(root: string, { settings, instructions }: Directory): { main: WorkerConfig; script: WorkerConfig } {
  const load = (name: string) => {
    const { $schema: _, ...config } = read(path.join(root, "packages", name, "wrangler.jsonc"));
    return { ...config, main: path.join(root, "packages", name, String(config["main"])) } as Record<string, unknown>;
  };
  const { model, budgets, sandbox, access, name } = settings;
  return {
    script: { ...load("script-worker"), name: `${name}-script` },
    main: { ...load("skymote"), name,
      vars: { OWNER: access.users[0]!.name, MODEL: model.id, PRICE: model.price, BUDGETS: budgets },
      r2_buckets: [{ binding: "SKILLS", bucket_name: `${name}-skills` }],
      // Only this Worker's identity is accepted by the runner at the other end.
      ...(sandbox ? { vpc_services: [{ binding: "HAWK", service_id: sandbox.vpcService }], oidc_tokens: [{ binding: "HAWK_TOKEN", audience: sandbox.audience }] } : {}),
      define: { SKYMOTE_INSTRUCTIONS: JSON.stringify(instructions) } },
  };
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
      case "vpc_service": return b["service_id"];
      case "oidc_token": return b["audience"];
      case "ai": return null;
      default: { const { name: _, type: _t, ...rest } = b; return rest; } // not ours, so it is shown as removed
    }
  };
  return new Map(bindings.filter((b) => b.type !== "secret_text").map((b) => [b.name, canonical({ type: b.type, value: value(b) })]));
}
const variable = (live: Live | undefined, name: string) => { const text = live?.bindings.find((b) => b.name === name && b.type === "plain_text")?.["text"]; return typeof text === "string" ? text : undefined; };

function compare(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, show: (key: string, value: string) => string, access: (key: string) => boolean = () => false): Change[] {
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((key) => {
    const old = before.get(key), now = after.get(key);
    if (old === now) return [];
    const text = old === undefined ? `+ ${show(key, now!)}` : now === undefined ? `- ${show(key, old)}` : show(key, old) === show(key, now) ? `~ ${show(key, now)}` : `~ ${show(key, old)}\n    → ${show(key, now)}`;
    return [{ access: access(key), text }];
  });
}
/** Settings of the Worker that are not bindings. */
const runtimeOf = (r: Readonly<Record<string, unknown>>) => new Map(["compatibility_date", "compatibility_flags", "limits"].map((key) => [key, canonical(r[key] ?? null)]));

/** Fails if this version of Skymote does not know what the deployed one did to the stored objects. */
function checkMigrations(main: WorkerConfig, live: Live) {
  const tags = (main["migrations"] as { tag: string }[]).map((m) => m.tag), tag = live.runtime["migration_tag"];
  if (tag != null && !tags.includes(String(tag))) throw new Error(`The deployed Worker has the objects of a newer Skymote (${String(tag)}). Use that version or a later one`);
}

/** Make the deployment what the directory says. `root` is where the workspace of Skymote is. */
export async function apply(at: string, root: string, connect: (directory: Directory) => Cloud, terminal: Terminal, options: Options = {}): Promise<"nothing" | "shown" | "declined" | "deployed"> {
  const directory = readDirectory(at), { settings, skills } = directory, { name } = settings, cloud = connect(directory);
  const configs = workers(root, directory), bucket = `${name}-skills`;

  // The instructions are compared apart, so the program is built without them here.
  const [live, built, builtScript] = await Promise.all([cloud.live(name), cloud.build({ ...configs.main, define: { SKYMOTE_INSTRUCTIONS: '""' } }), cloud.build(configs.script)]);
  if (live) checkMigrations(configs.main, live);
  // A script cannot go on in another version of its Worker, so another version is another Worker.
  const script = `${name}-script-${builtScript.slice(0, 8)}`;
  const { cloudflare: _, ...kept } = settings;
  const manifest: Manifest = { version: 1, settings: kept, instructions: sha256(directory.instructions), skills: Object.fromEntries([...skills].map(([key, file]) => [key, file.sha256])), worker: built, script };
  const release = sha256(canonical(manifest)).slice(0, 32), config = complete(configs.main, script, release);

  // Secrets are only looked for by name.
  const needed = (configs.main["secrets"] as { required: string[] }).required, there = live ? await cloud.secrets(name) : [];
  const missing = needed.filter((secret) => !there.includes(secret));
  if (missing.length && !options.secretsFile) throw new Error(live ? `The Worker ${name} has no secret ${missing.join(", ")}. Set it with \`wrangler secret put\`` : `${name} does not exist yet. Give its secrets (${missing.join(", ")}) with --secrets-file`);
  if (options.secretsFile) {
    // A secret that is there would be replaced without being shown.
    const given = Object.keys(JSON.parse(readFileSync(options.secretsFile, "utf8")) as object).sort();
    if (canonical(given) !== canonical([...missing].sort())) throw new Error(`The file with secrets must contain exactly what is missing (${missing.join(", ") || "nothing"}). Change others with \`wrangler secret put\``);
  }

  const owner = variable(live, "OWNER");
  if (owner !== undefined && owner !== settings.access.users[0]!.name) throw new Error(`The user is called ${owner}. With another name all sessions would be hidden`);

  const hasBucket = await cloud.hasBucket(bucket), running = variable(live, "RELEASE");
  const last = running !== undefined && hasBucket ? await cloud.get(bucket, manifestOf(running)) : undefined, before = last === undefined ? undefined : JSON.parse(last) as Manifest;
  const show = (key: string, value: string) => { const v = (JSON.parse(value) as { value: unknown }).value; return `${key}${v === null ? "" : `: ${typeof v === "string" ? v : canonical(v)}`}`; };
  const wanted = expected(config), found = live ? present(live) : new Map<string, string>();
  wanted.delete("RELEASE"); found.delete("RELEASE");
  const changes: Change[] = [
    ...compare(found, wanted, show, (key) => key === "OWNER"),
    ...compare(live ? runtimeOf(live.runtime) : new Map(), runtimeOf(configs.main), (key, value) => `${key}: ${value}`),
    ...compare(new Map(Object.entries(before?.skills ?? {})), new Map(Object.entries(manifest.skills)), (key) => `skills/${key}`),
    ...(before?.instructions === manifest.instructions ? [] : before || directory.instructions ? [{ access: false, text: "~ instructions.md" }] : []),
    ...(before?.worker === built ? [] : [{ access: false, text: live && !before ? "~ the program (what is deployed is not known)" : "~ the program" }]),
    ...missing.map((secret) => ({ access: true, text: `+ secret ${secret}` })),
  ];
  if (live && running === release && changes.length === 0) { terminal.say(`${name} is up to date (release ${release}).`); return "nothing"; }

  const access = changes.filter((c) => c.access), others = changes.filter((c) => !c.access), lines = (list: Change[]) => list.map((c) => `  ${c.text}`).join("\n");
  terminal.say(live ? `Changes of ${name}, from ${running === undefined ? "a version without a release" : `release ${running}`} to ${release}:` : `${name} will be created, with release ${release}:`);
  if (access.length) terminal.say(`\nWho has access:\n${lines(access)}`);
  terminal.say(`\n${access.length ? "Everything else" : "Access stays as it is. Everything else"}:\n${others.length ? lines(others) : "  no difference"}\n`);
  if (options.dryRun) return "shown";

  const agree = async (question: string, already: boolean | undefined, flag: string) => {
    const answer = already || await terminal.ask(question);
    if (answer === undefined) throw new Error(`Nobody can be asked here. Use ${flag}`);
    return answer;
  };
  if (access.length && !await agree("Change who has access?", options.allowAccessChange, "--allow-access-change")) return "declined";
  if (!await agree("Deploy this?", options.yes, "--yes")) return "declined";

  if (!hasBucket) await cloud.createBucket(bucket);
  if (await cloud.get(bucket, manifestOf(release)) === undefined) {
    const waiting = [...skills];
    terminal.say(`Uploading ${waiting.length} files of skills`);
    await Promise.all(Array.from({ length: UPLOADS }, async () => { for (let next; (next = waiting.shift()); ) await cloud.put(bucket, `releases/${release}/skills/${next[0]}`, next[1].file); }));
    const temporary = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "skymote-apply-")), file = path.join(temporary, "manifest.json");
    // Last, because it says that the release is complete.
    try { writeFileSync(file, canonical(manifest)); await cloud.put(bucket, manifestOf(release), file); } finally { rmSync(temporary, { recursive: true, force: true }); }
  }
  const message = `skymote apply: release ${release}`;
  if (!await cloud.live(script)) { terminal.say(`Deploying ${script}`); await cloud.deploy({ ...configs.script, name: script }, message); }
  if ((await cloud.live(name))?.id !== live?.id) throw new Error(`Somebody else has deployed ${name} meanwhile. Nothing was switched; run this again`);
  terminal.say(`Deploying ${name}`);
  await cloud.deploy(config, message, options.secretsFile);
  if (variable(await cloud.live(name), "RELEASE") !== release) throw new Error(`${name} was deployed, but does not say that it runs release ${release}`);
  terminal.say(`${name} runs release ${release}.`);
  return "deployed";
}

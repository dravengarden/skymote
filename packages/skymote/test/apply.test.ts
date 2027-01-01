import assert from "node:assert/strict"; import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import path from "node:path"; import { after, test } from "node:test";
import { apply, type Options } from "../src/apply/apply.ts"; import type { Cloud, Live, Program, WorkerConfig } from "../src/apply/cloud.ts"; import { canonical, parseJsonc, readDirectory, RESERVED, sha256 } from "../src/apply/directory.ts";

const root = path.resolve(import.meta.dirname, "../../.."), base = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "skymote-apply-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
const SETTINGS = { name: "sky", model: { id: "@cf/a/b", price: { input: 1, cached: 0.1, output: 2 } }, budgets: [{ window: "7d", usd: 5 }], access: { users: [{ name: "ann" }] } };
const VPC = { vpcService: "0".repeat(36), audience: "m" };
const skill = (name: string, more = "") => `---\nname: ${name}\ndescription: Does ${name}.\n---\n${more}`;
let count = 0;
function directory(files: Record<string, string> = {}, settings: object = {}) {
  const at = path.join(base, String(count++));
  for (const [name, text] of Object.entries({ "skymote.jsonc": JSON.stringify({ ...SETTINGS, ...settings }), ...files })) { mkdirSync(path.dirname(path.join(at, name)), { recursive: true }); writeFileSync(path.join(at, name), text); }
  return at;
}

const others = (config: WorkerConfig) => { const list = (key: string) => (config[key] ?? []) as Record<string, string>[]; return [
  ...list("d1_databases").map((b) => ({ name: b["binding"]!, type: "d1", database_id: b["database_id"] })), ...list("kv_namespaces").map((b) => ({ name: b["binding"]!, type: "kv_namespace", namespace_id: b["id"] })),
  ...list("services").map((b) => ({ name: b["binding"]!, type: "service", service: b["service"], ...(b["entrypoint"] ? { entrypoint: b["entrypoint"] } : {}) }))]; };
/** Cloudflare in memory. It fails before the change number `failAt`. */
class Fake implements Cloud {
  workers = new Map<string, { live: Live }>(); buckets = new Map<string, Map<string, string>>(); log: string[] = [];
  failAt = Infinity; source = "one"; script = "one"; #changes = 0;
  #change(what: string) { if (++this.#changes === this.failAt) throw new Error("cut off"); this.log.push(what); }
  restart(failAt = Infinity) { this.#changes = 0; this.failAt = failAt; this.log = []; return this; }
  async live(worker: string) { return this.workers.get(worker)?.live; }
  async hasBucket(bucket: string) { return this.buckets.has(bucket); }
  async createBucket(bucket: string) { this.#change(`create ${bucket}`); this.buckets.set(bucket, new Map()); }
  async get(bucket: string, key: string) { return this.buckets.get(bucket)!.get(key); }
  async put(bucket: string, key: string, data: Uint8Array) { this.#change(`put ${key.replace(/[0-9a-f]{32}/, "R")}`); this.buckets.get(bucket)!.set(key, Buffer.from(data).toString()); }
  built?: WorkerConfig; code = "";
  async build(config: WorkerConfig): Promise<Program> {
    const main = config.name === "sky", code = main ? `${this.source} ${(config["define"] as Record<string, string>)["SKYMOTE_INSTRUCTIONS"]}` : this.script;
    if (main) this.built = config;
    return { digest: sha256(code), files: new Map([["index.js", Buffer.from(code)]]) };
  }
  async deploy(config: WorkerConfig, program: Program, _message: string) {
    if (config.name === "sky") this.code = Buffer.from(program.files.get("index.js")!).toString();
    this.#change(`deploy ${config.name}`);
    const vars = Object.entries((config["vars"] ?? {}) as object).map(([name, v]) => (typeof v === "string" ? { name, type: "plain_text", text: v } : { name, type: "json", json: v }));
    const objects = (config["durable_objects"] as { bindings: object[] }).bindings.map((b) => ({ ...b, type: "durable_object_namespace", namespace_id: "x" })) as unknown as Live["bindings"];
    const buckets = ((config["r2_buckets"] ?? []) as { binding: string; bucket_name: string }[]).map((b) => ({ name: b.binding, type: "r2_bucket", bucket_name: b.bucket_name }));
    this.workers.set(config.name, { live: { id: `v${Math.random()}`, bindings: [...vars, ...objects, ...buckets, ...others(config), ...((config["vpc_services"] ?? []) as { binding: string; service_id: string }[]).map((b) => ({ name: b.binding, type: "vpc_service", service_id: b.service_id })), ...((config["oidc_tokens"] ?? []) as { binding: string; audience: string }[]).map((b) => ({ name: b.binding, type: "oidc_token", audience: b.audience })), ...(config["ai"] ? [{ name: "AI", type: "ai", project: "p" }] : [])],
      runtime: { migration_tag: (config["migrations"] as { tag: string }[]).at(-1)!.tag, compatibility_date: config["compatibility_date"], compatibility_flags: config["compatibility_flags"], limits: config["limits"], usage_model: "standard" } } });
    return `https://${config.name}.example.workers.dev`;
  }
  async remove(worker: string) { this.#change(`remove ${worker}`); assert.ok(this.workers.delete(worker)); }
  get script_() { return this.workers.get("sky")!.live.bindings.find((b) => b.name === "SCRIPT")!["script_name"] as string; }
  get release() { return this.workers.get("sky")!.live.bindings.find((b) => b.name === "RELEASE")!["text"] as string; }
}
const all: Options = { yes: true, allowAccessChange: true };
async function run(at: string, cloud: Cloud, options: Options = { yes: true }, answers: (boolean | undefined)[] = []) {
  let said = "";
  const { status: result, ...more } = await apply(at, root, () => cloud, { say: (t) => { said += `${t}\n`; }, ask: async (q) => { said += `${q}\n`; return answers.shift(); } }, options);
  return { result, said, ...more };
}
const created = async (at = directory()) => { const cloud = new Fake(); await run(at, cloud, all); return cloud.restart(); };

test("settings: comments, trailing commas, and nothing unknown", () => {
  assert.deepEqual(parseJsonc(`{ // a\n "u": "http://x/*y*/,]", /* b, */ "l": [1, 2, ], }`), { u: "http://x/*y*/,]", l: [1, 2] });
  assert.equal(canonical({ b: 1, a: [{ d: 1, c: 2 }] }), `{"a":[{"c":2,"d":1}],"b":1}`);
  const wrong: [object, RegExp][] = [[{ budget: [] }, /unknown field `budget`/], [{ name: "Sky" }, /`name`/], [{ budgets: [] }, /at least one budget/], [{ budgets: [{ window: "7d", usd: 1, extra: 1 }] }, /unknown field `extra`/],
    [{ sandbox: false }, /called `sandboxes` now/], [{ sandboxes: true }, /`sandboxes` is an object/], [{ sandboxes: {} }, /1 to 8/], [{ sandboxes: { A: { container: "lite" } } }, /a name has/], [{ sandboxes: { a: { container: "huge" } } }, /one of lite/], [{ sandboxes: { a: { container: "lite", audience: "x" } } }, /unknown field `audience`/], [{ sandboxes: { a: { container: "lite", downloads: 1 } } }, /true or false/], [{ sandboxes: { a: { container: "lite", max: 0 } } }, /`max`/], [{ sandboxes: { a: VPC, "a-token": VPC } }, /too similar/], [{ sessions: { keepDays: 0 } }, /keepDays` is a whole number/], [{ sessions: { keepDays: "1" } }, /keepDays/], [{ sessions: {} }, /no `keepDays`/], [{ access: { users: [] } }, /exactly one/], [{ access: { users: [{ name: "a/b" }] } }, /name of a user/], [{ access: { users: [{ name: "a~b" }] } }, /name of a user/], [{ access: { users: [{ name: "ann" }], host: [] } }, /unknown field `host`/], [{ sandboxes: { a: { vpcService: "x", audience: "y" } } }, /vpcService/]];
  for (const [settings, error] of wrong) assert.throws(() => readDirectory(directory({}, settings)), error);
});
test("skills: whole, visible, and inside the directory", () => {
  const ok = readDirectory(directory({ "skills/a/SKILL.md": skill("a"), "skills/a/bin/run.sh": "x", "README.md": "" }));
  assert.deepEqual([...ok.skills.keys()], ["a/SKILL.md", "a/bin/run.sh"]);
  const wrong: [Record<string, string>, RegExp][] = [[{ "skills/a/x": "" }, /no SKILL.md/], [{ "skills/a.md": "" }, /belongs to no skill/], [{ "skills/a/SKILL.md": skill("b") }, /name: a/], [{ "skills/a/SKILL.md": skill("a"), "skills/a/.env": "" }, /hidden/], [{ "skill/a/SKILL.md": skill("a") }, /skill is not part/], [{ "skills/a/SKILL.md": skill("a"), "skills/a/big": "x".repeat(2 ** 21) }, /2 MiB/]];
  for (const [files, error] of wrong) assert.throws(() => readDirectory(directory(files)), error);
  const linked = directory({ "skills/a/SKILL.md": skill("a") }); symlinkSync("/etc/passwd", path.join(linked, "skills/a/link"));
  assert.throws(() => readDirectory(linked), /not a normal file/);
});

test("from nothing: everything is created in order, and a second time there is nothing to do", async () => {
  const cloud = new Fake(), at = directory({ "skills/a/SKILL.md": skill("a") });
  await assert.rejects(run(at, cloud), { code: "confirmation_needed", exit: 3, hint: /--allow-access-change/ }); assert.deepEqual(cloud.log, []);
  const { said, url } = await run(at, cloud, all);
  assert.deepEqual(cloud.log, ["create sky-skills", "put releases/R/skills/a/SKILL.md", "put releases/R/manifest.json", `deploy ${cloud.script_}`, "deploy sky"]);
  assert.match(said, /Who has access:\n  \+ OWNER: ann\n  \+ TOKEN_DAYS: 90\n\n/); assert.equal(url, "https://sky.example.workers.dev");
  assert.equal((await run(at, cloud.restart())).result, "nothing"); assert.deepEqual(cloud.log, []);
});
test("stopped before any change and run again, the result is the same", async () => {
  const old = directory({ "skills/a/SKILL.md": skill("a") }), at = directory({ "instructions.md": "Be brief", "skills/a/SKILL.md": skill("a", "new"), "skills/b/SKILL.md": skill("b") }, { budgets: [{ window: "7d", usd: 6 }] });
  const whole = await created(old); whole.script = "two"; await run(at, whole); const steps = whole.log.length; assert.equal(steps, 6);
  for (let step = 1; step <= steps; step++) {
    const cloud = await created(old), before = cloud.release; cloud.script = "two";
    if (step === steps) { assert.match((await run(at, cloud.restart(step))).said, /could not be deleted: cut off/); assert.equal(cloud.release, whole.release); continue; } // it was switched already
    await assert.rejects(run(at, cloud.restart(step)), /cut off/); assert.equal(cloud.release, before, "nothing is switched before the end");
    await run(at, cloud.restart());
    assert.equal(cloud.release, whole.release); assert.deepEqual(new Map([...cloud.buckets.get("sky-skills")!].sort()), new Map([...whole.buckets.get("sky-skills")!].sort()));
  }
});
test("the changes are shown against what is deployed", async () => {
  const cloud = await created(directory({ "skills/a/SKILL.md": skill("a"), "skills/b/SKILL.md": skill("b") }));
  const at = directory({ "instructions.md": "Be brief", "skills/a/SKILL.md": skill("a", "new") }, { budgets: [{ window: "7d", usd: 6 }] });
  const { said, result } = await run(at, cloud, { dryRun: true });
  assert.equal(result, "shown"); assert.deepEqual(cloud.log, []);
  assert.match(said, /Access stays as it is/); for (const line of [/~ BUDGETS: .*"usd":5.*\n\s+→ .*"usd":6/, /~ skills\/a\/SKILL.md/, /- skills\/b\/SKILL.md/, /~ instructions.md/]) assert.match(said, line);
  assert.doesNotMatch(said, /MODEL|PRICE|SCRIPT|compatibility|the program|→ skills/);
});
test("sessions can be kept shorter, and there are no sandboxes unless a place is given", async () => {
  const cloud = await created(), sky = cloud.workers.get("sky")!, text = (name: string) => sky.live.bindings.find((b) => b.name === name)?.["text"]; assert.equal(text("SANDBOXES"), "off");
  assert.deepEqual((await run(directory({}, { sandboxes: false, sessions: { keepDays: 1 } }), cloud)).changes, [{ what: "KEEP_DAYS", access: false, to: 1 }]);
  assert.deepEqual((await run(directory(), cloud)).changes, [{ what: "KEEP_DAYS", access: false, from: 1 }]);
  // One from before, which kept files in memory.
  const now = cloud.workers.get("sky")!; now.live = { ...now.live, bindings: now.live.bindings.filter((b) => b.name !== "SANDBOXES") };
  assert.deepEqual((await run(directory(), cloud)).changes, [{ what: "SANDBOXES", access: false, to: "off" }]);
});
test("several places for sandboxes: the first one stays the default, and only containers need containers", async () => {
  const cloud = new Fake(), deploy = cloud.deploy.bind(cloud); let config: WorkerConfig | undefined; cloud.deploy = async (c, p, m) => { if (c.name === "sky") config = c; return deploy(c, p, m); };
  await run(directory({}, { sandboxes: { zed: VPC } }), cloud, all); assert.equal(config!["containers"], undefined);
  const at = directory({}, { sandboxes: { zed: { ...VPC, max: 2 }, cloud: { container: "basic", downloads: true, about: "Small." } } }); await run(at, cloud);
  assert.deepEqual((config!["vars"] as any).SANDBOXES, [{ name: "zed", max: 2, runner: true }, { name: "cloud", about: "Small.", container: "basic", downloads: true }]);
  assert.deepEqual([config!["vpc_services"], config!["oidc_tokens"], config!["containers"]], [[{ binding: "RUNNER_ZED", service_id: VPC.vpcService }], [{ binding: "RUNNER_ZED_TOKEN", audience: "m" }], [{ class_name: "Box", scheduling_policy: "durable_object" }]]);
  assert.equal((await run(at, cloud)).result, "nothing");
});
test("back to an old release: it is still there and only the main Worker changes", async () => {
  const old = directory({ "skills/a/SKILL.md": skill("a") }), cloud = await created(old), first = cloud.release;
  await run(directory({ "skills/a/SKILL.md": skill("a", "new") }), cloud); assert.notEqual(cloud.release, first);
  await run(old, cloud.restart()); assert.equal(cloud.release, first); assert.deepEqual(cloud.log, ["deploy sky"]);
});
test("a change made elsewhere is found and undone", async () => {
  const at = directory(), cloud = await created(at), { live } = cloud.workers.get("sky")!;
  cloud.workers.get("sky")!.live = { ...live, bindings: [...live.bindings.filter((b) => b.name !== "MODEL"), { name: "EXTRA", type: "kv_namespace", namespace_id: "k" }] };
  const { said } = await run(at, cloud); assert.match(said, /\+ MODEL/); assert.match(said, /- EXTRA/); assert.deepEqual(cloud.log, ["deploy sky"]);
  assert.equal((await run(at, cloud)).result, "nothing");
});
test("what must never happen is refused before any change", async () => {
  const at = directory(), cloud = await created(at), sky = cloud.workers.get("sky")!, live = sky.live;
  await assert.rejects(run(directory({}, { access: { users: [{ name: "bob" }] } }), cloud, { yes: true, allowAccessChange: true }), /called ann/);
  sky.live = { ...live, runtime: { ...live.runtime, migration_tag: "v99" } }; await assert.rejects(run(at, cloud), /newer Skymote/); sky.live = live;
  assert.deepEqual(cloud.log, []);
});
test("without an answer nothing happens, and not over somebody else's deployment", async () => {
  const cloud = await created(), at = directory({ "instructions.md": "Be brief" });
  await assert.rejects(run(at, cloud, {}), { code: "confirmation_needed", hint: /--plan/ }); assert.equal((await run(at, cloud, {}, [false])).result, "declined"); assert.deepEqual(cloud.log, []);
  const put = cloud.put.bind(cloud); cloud.put = async (...a) => { await put(...a); const sky = cloud.workers.get("sky")!; sky.live = { ...sky.live, id: "other" }; };
  await assert.rejects(run(at, cloud), /Somebody else/); assert.ok(!cloud.log.some((l) => l === "deploy sky"));
});
test("a plan is deployed only as it was shown", async () => {
  const cloud = await created(), at = directory({ "instructions.md": "Be brief" }), { plan, changes } = await run(at, cloud, { dryRun: true });
  assert.deepEqual(changes, [{ what: "instructions.md", access: false, from: true, to: true }]);
  await assert.rejects(run(directory({ "instructions.md": "Be rude" }), cloud, { plan }), { code: "plan_changed", exit: 3 });
  const sky = cloud.workers.get("sky")!, { live } = sky; sky.live = { ...live, id: "other" }; await assert.rejects(run(at, cloud, { plan }), { code: "plan_changed" }); sky.live = live;
  assert.deepEqual(cloud.log, []); assert.equal((await run(at, cloud, { plan })).result, "deployed");
  const access = directory({}, { access: { ...SETTINGS.access, tokenDays: 30 } }), shown = await run(access, cloud, { dryRun: true });
  assert.deepEqual(shown.changes.filter((c) => c.access), [{ what: "TOKEN_DAYS", access: true, from: 90, to: 30 }]);
  await assert.rejects(run(access, cloud, { plan: shown.plan }), { code: "confirmation_needed" }, "a plan alone does not change access"); await run(access, cloud, { plan: shown.plan, allowAccessChange: true });
});
test("the script Worker that is replaced is deleted, and never another one", async () => {
  const at = directory(), cloud = await created(at), first = cloud.script_; cloud.script = "two"; const { removed } = await run(at, cloud);
  assert.equal(removed, first); assert.ok(!cloud.workers.has(removed!)); assert.equal(cloud.workers.size, 2);
  const sky = cloud.workers.get("sky")!; cloud.workers.set("other-script", sky); sky.live = { ...sky.live, bindings: sky.live.bindings.map((b) => (b.name === "SCRIPT" ? { ...b, script_name: "other-script" } : b)) };
  await run(at, cloud); assert.ok(cloud.workers.has("other-script"));
});
test("a plan names the account, and going back meanwhile keeps the script Worker", async () => {
  const at = directory(), elsewhere = directory({}, { cloudflare: { profile: "other" } }), here = await run(at, new Fake(), { dryRun: true }), there = await run(elsewhere, new Fake(), { dryRun: true });
  assert.equal(here.release, there.release); assert.notEqual(here.plan, there.plan); assert.equal(there.profile, "other");
  const cloud = await created(at), before = cloud.workers.get("sky")!, first = cloud.script_, live = cloud.live.bind(cloud); cloud.script = "two";
  let switched = 0; cloud.live = async (worker) => { if (worker === "sky" && cloud.log.includes("deploy sky") && ++switched === 2) cloud.workers.set("sky", before); return live(worker); };
  assert.equal((await run(at, cloud)).removed, undefined); assert.ok(cloud.workers.has(first));
});
test("what is uploaded is what was read", async () => {
  const at = directory({ "skills/a/SKILL.md": skill("a", "as shown") }), cloud = new Fake(), create = cloud.createBucket.bind(cloud);
  cloud.createBucket = async (bucket) => { writeFileSync(path.join(at, "skills/a/SKILL.md"), skill("a", "changed")); return create(bucket); };
  await run(at, cloud, all); assert.match(cloud.buckets.get("sky-skills")!.get(`releases/${cloud.release}/skills/a/SKILL.md`)!, /as shown/);
});

test("hostTools is checked, recorded and any difference changes access", async () => {
  const access = { ...SETTINGS.access, hosts: [{ name: "build", keys: ["A".repeat(43)], users: ["ann"] }] };
  const hostTools = { books: { from: ["build"], about: "Find books." } };
  for (const settings of [{ hostTools }, { access, hostTools, connections: {} }, { access, hostTools: { books: { from: ["build"], about: "x", extra: true } } }])
    assert.throws(() => readDirectory(directory({}, settings)));
  const at = directory({}, { access, hostTools }), cloud = await created(directory({}, { access }));
  await assert.rejects(run(at, cloud), { code: "confirmation_needed" });
  await run(at, cloud, all);
  const manifest = await cloud.get("sky-skills", "releases/" + cloud.release + "/manifest.json");
  assert.deepEqual(JSON.parse(manifest!).settings.hostTools, hostTools);
  for (const change of [{ access }, { access, hostTools: { books: { ...hostTools.books, about: "Other" } } }]) {
    const shown = await run(directory({}, change), cloud, { dryRun: true });
    assert.ok(shown.changes.some(c => c.access && c.what === "HOST_TOOLS"));
  }
});
test("agent.ts: what it imports may stand beside it, and the program gets it and the instructions", async () => {
  assert.throws(() => readDirectory(directory({ "shop.ts": "" })), /not used without an agent.ts/); assert.throws(() => readDirectory(directory({ "agent.ts": "", "notes.jsonc": "{}" })), /notes.jsonc is not part/);
  const text = 'Say "$&" and \\n', at = directory({ "agent.ts": "", "shop.ts": "", "package.json": "{}", "node_modules/x/index.js": "", "lib/a.ts": "", "instructions.md": text }), cloud = await created(at);
  assert.equal((cloud.built!["alias"] as Record<string, string>)["skymote/agent"], readDirectory(at).agent); assert.equal(cloud.code, `one ${JSON.stringify(text)}`);
  const plain = await created(); assert.equal(plain.built!["alias"], undefined); assert.equal(plain.code, 'one ""');
});
const PROVIDER = { api: "openai-completions", url: "https://api.example.com/v1/", secret: "MODEL_KEY", context: 128000 }, D1 = "0a1b2c3d-0000-4000-8000-000000000000", KV = "0123456789abcdef0123456789abcdef";
test("bindings, secrets and a provider: checked, and no name of Skymote is taken", () => {
  const env = new Set([...readFileSync(path.join(root, "packages/skymote/src/env.ts"), "utf8").matchAll(/^  readonly (\w+)\??:/gm)].map((m) => m[1])); assert.ok(env.size > 15); assert.deepEqual([...env].filter((name) => !RESERVED.has(name!)), []);
  const model = (provider: object, id = "gpt") => ({ secrets: ["MODEL_KEY"], model: { ...SETTINGS.model, id, provider } });
  assert.deepEqual(readDirectory(directory({}, model(PROVIDER))).settings.model.provider, { ...PROVIDER, url: "https://api.example.com/v1", reasoning: false });
  const wrong: [object, RegExp][] = [[{ secrets: ["OWNER_TOKEN"] }, /belongs to Skymote/], [{ secrets: ["ENROLL_A"] }, /belongs to Skymote/], [{ secrets: ["a"] }, /not valid/], [{ secrets: ["A", "A"] }, /twice/], [{ secrets: { A: "value" } }, /list of names/],
    [{ bindings: { AI: { d1: D1 } } }, /belongs to Skymote/], [{ bindings: { RUNNER_X: { d1: D1 } } }, /belongs to Skymote/], [{ bindings: { A: { d1: D1, kv: KV } } }, /exactly one/], [{ bindings: { A: {} } }, /exactly one/], [{ bindings: { A: { kv: KV, entrypoint: "B" } } }, /exactly one/], [{ bindings: { A: { d1: "x" } } }, /id of the database/], [{ bindings: { A: { kv: KV } }, secrets: ["A"] }, /and in `secrets`/],
    [{ model: { ...SETTINGS.model, id: "gpt" } }, /Workers AI/], [model({ ...PROVIDER, url: "http://x.y" }), /https/], [model({ ...PROVIDER, url: "https://a:b@x.y" }), /https/], [model({ ...PROVIDER, secret: "OTHER" }), /from `secrets`/], [model({ ...PROVIDER, api: "x" }), /one of/], [model({ ...PROVIDER, context: 1 }), /context/], [model({ ...PROVIDER, key: "sk" }), /unknown field `key`/]];
  for (const [settings, error] of wrong) assert.throws(() => readDirectory(directory({}, settings)), error, JSON.stringify(settings));
});
test("bindings are compared with what is deployed, and missing secrets are named", async () => {
  const at = directory({}, { bindings: { DB: { d1: D1 }, CACHE: { kv: KV }, FILES: { r2: "files" }, SHOP: { worker: "shop" }, API: { worker: "shop", entrypoint: "Api" } }, secrets: ["SHOP_KEY", "MODEL_KEY"], model: { ...SETTINGS.model, id: "gpt", provider: PROVIDER } }), cloud = await created();
  const first = await run(at, cloud); assert.deepEqual(first.changes.map((c) => c.what), ["API", "CACHE", "DB", "FILES", "MODEL", "PROVIDER", "SHOP"]); assert.deepEqual(first.missingSecrets, ["SHOP_KEY", "MODEL_KEY"]); assert.match(first.said, /secrets set/);
  const sky = cloud.workers.get("sky")!; sky.live = { ...sky.live, bindings: [...sky.live.bindings, { name: "SHOP_KEY", type: "secret_text" }] };
  const again = await run(at, cloud); assert.equal(again.result, "nothing"); assert.deepEqual(again.missingSecrets, ["MODEL_KEY"]);
  assert.deepEqual((await run(directory(), cloud, { dryRun: true })).changes.map((c) => c.what), first.changes.map((c) => c.what));
});

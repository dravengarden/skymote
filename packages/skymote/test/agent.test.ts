import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { defineAgent } from "../src/agent.ts";
import { Wrangler } from "../src/apply/cloud.ts";
import { readDirectory } from "../src/apply/directory.ts";
import { workers } from "../src/apply/apply.ts";
import { fn, functions } from "../src/functions.ts";
import { newId } from "../src/id.ts";
import { checkParts, type PartSession } from "../src/part.ts";
import { roleOf } from "../src/prompt.ts";
import { sandbox, SANDBOX_PART } from "../src/tools.ts";

const root = path.resolve(import.meta.dirname, "../../.."), base = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "skymote-agent-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
const one = { one: fn({ description: "One.", run: () => 1 }) };

test("an id is short, and no two letters look alike", () => {
  const ids = Array.from({ length: 1000 }, () => newId("op")); assert.equal(new Set(ids).size, 1000);
  for (const id of ids) assert.match(id, /^op-[0123456789abcdefghjkmnpqrstvwxyz]{10}$/);
});
test("mistakes in an agent are found when it is loaded", () => {
  for (const name of ["Shop", "sandbox", "my_shop", ""]) assert.throws(() => functions(name, "x", one), /cannot be the name/);
  for (const key of ["a-b", "a__b", "1a"]) assert.throws(() => functions("shop", "x", { [key]: one.one }), /not a good name/);
  assert.throws(() => defineAgent({ parts: [functions("shop", "x", one), functions("shop", "y", one)] }), /two sets of functions called "shop"/);
  assert.throws(() => defineAgent({ promt: "x" } as never), /no `promt`/); assert.throws(() => defineAgent({ prompt: " " }), /empty/); assert.throws(() => defineAgent({ limits: { scriptMs: 0 } }), /scriptMs/);
});
test("no part replaces another or what the session needs", () => {
  const tool = (name: string) => ({ name, description: "", parameters: {}, execute: async () => ({ output: [] }) }) as never, part = (name: string, ...tools: string[]) => ({ name, tools: tools.map(tool) });
  checkParts([part("a", "x"), part("b", "y")], ["books"]);
  for (const parts of [[part("a"), part("a")], [part("skymote.limits")], [part("a", "codemode")], [part("a", "x-y"), part("b", "x_y")], [part("a", "books__find")]]) assert.throws(() => checkParts(parts, ["books"]), /two parts|same name/);
});
test("another prompt replaces the role and keeps the rules for scripts", () => {
  const own = roleOf(false, "You look after my shop."); assert.match(own, /^You look after my shop\.\n\nYou work by running JavaScript/); assert.match(own, /Rules for scripts/); assert.doesNotMatch(own, /skymote/);
  assert.match(roleOf(true), /^You are skymote, an agent that finishes the user's task by running JavaScript/); assert.match(roleOf(true), /Say plainly if something failed or is not possible\.$/);
});
test("a set of functions is made for a session", () => {
  const made = (functions("shop", "Orders.", one) as (s: PartSession) => ReturnType<typeof Object>)({ env: {} } as PartSession);
  assert.deepEqual(made.namespace, { name: "shop", description: "Orders." }); assert.equal(made.tools[0].name, "shop__one"); assert.deepEqual(made.tools[0].callers, ["tools"]);
});
test("sandbox() does nothing in a deployment without a place for them, and the examples are whole directories", () => {
  const made = sandbox()({ env: { SANDBOXES: "off" } } as never as PartSession); assert.equal(made.tools, undefined); assert.notEqual(made.name, SANDBOX_PART);
  for (const name of ["weather", "notes"]) assert.equal(readDirectory(path.join(root, "examples", name)).agent, path.join(root, "examples", name, "agent.ts"));
});
test("agent.ts is bundled from anywhere with its packages, always as the same program", async () => {
  const at = (name: string) => {
    const dir = path.join(base, name), write = (file: string, text: string) => { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), text); };
    write("skymote.jsonc", JSON.stringify({ name: "sky", model: { id: "@cf/a/b", price: { input: 1, cached: 0.1, output: 2 } }, budgets: [{ window: "7d", usd: 5 }], access: { users: [{ name: "ann" }] } }));
    write("package.json", "{}"); write("node_modules/dep/package.json", `{ "name": "dep", "main": "index.js" }`); write("node_modules/dep/index.js", `exports.word = "FROM_A_PACKAGE";`);
    write("lib/shop.ts", `import { fn, functions } from "skymote"; import { word } from "dep"; export const shop = functions("shop", "Orders.", { word: fn({ description: "A word.", run: () => word }) });`);
    write("agent.ts", `import { defineAgent } from "skymote"; import { sandbox } from "skymote/sandbox"; import { shop } from "./lib/shop.ts"; export default defineAgent({ prompt: "MY_OWN_PROMPT", parts: [shop, sandbox()] });`);
    return readDirectory(dir);
  };
  const cloud = new Wrangler(root, undefined), build = (d: ReturnType<typeof at>) => cloud.build(workers(root, d).main, [path.dirname(d.agent!)]);
  const [a, b] = [await build(at("a")), await build(at("deeper/in/b"))], code = Buffer.from(a.files.get("index.js")!).toString();
  assert.match(code, /FROM_A_PACKAGE/); assert.match(code, /MY_OWN_PROMPT/); assert.match(code, /@@ SKYMOTE INSTRUCTIONS @@/); assert.equal(a.digest, b.digest);
});

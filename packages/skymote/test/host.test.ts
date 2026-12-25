import assert from "node:assert/strict"; import { test } from "node:test";
import { checkSettings } from "../src/apply/directory.ts"; import { isHosted, scopeOf, stillGranted, verify, type Host } from "../src/host.ts"; import { claimsFor, newKey, signed } from "./tokens.ts";

const NOW = Date.UTC(2026, 0, 1), AT = "https://sky.example", key = await newKey(), old = await newKey(), HOSTS: Host[] = [{ name: "matrix", keys: [old.public, key.public], users: ["ann"] }, { name: "other", keys: [(await newKey()).public], users: ["ann"] }];
const good = claimsFor({ aud: AT }, NOW), check = async (claims: object, more: Parameters<typeof signed>[2] = {}, by = key) => verify(await signed(by, { ...good, ...claims }, more), HOSTS, AT, NOW);
test("a token of a host is taken with either key, and says whose objects it is for", async () => {
  for (const by of [key, old]) assert.deepEqual(await check({}, {}, by), { grant: { host: "matrix", user: "ann", sid: "sess-1", key: by.public, audience: AT, until: good.exp * 1000 }, allowance: { rev: 1, spend: 1_000_000 } });
  const { grant } = (await check({}))!; assert.equal(scopeOf(grant), "matrix~ann~sess-1"); assert.ok(isHosted(scopeOf(grant))); assert.ok(!isHosted("ann"));
});
test("anything that is not right is refused", async () => {
  const s = NOW / 1000;
  for (const wrong of [{ iss: "other" }, { iss: "x" }, { iss: undefined }, { aud: "https://else.example" }, { aud: [AT] }, { aud: undefined }, { sub: "bob" }, { sub: ["ann"] }, { sid: "" }, { sid: "a/b" }, { sid: "a~b" }, { sid: "x".repeat(65) }, { sid: 1 }, { rev: 0 }, { rev: 1.5 }, { rev: "1" }, { spend: -1 }, { spend: "9" }, { spend: undefined }, { spend: 2 ** 60 },
    { exp: s }, { exp: s + 901 }, { iat: s + 61, exp: s + 500 }, { iat: s - 901 }, { exp: undefined }, { iat: undefined }, { iat: s + 10, exp: s + 5 }]) assert.equal(await check(wrong), undefined, JSON.stringify(wrong));
  for (const header of [{ alg: "none" }, { alg: "HS256" }, { alg: "Ed25519" }, { alg: undefined }, { crit: ["x"] }]) assert.equal(await check({}, { header }), undefined, JSON.stringify(header));
  assert.equal(await check({}, {}, await newKey()), undefined); const token = await signed(key, good), [h, b, sig] = token.split(".") as [string, string, string], other = (await signed(key, { ...good, sid: "sess-2" })).split(".")[1];
  for (const text of [`${h}.${other}.${sig}`, `${h}.${b}.`, `${h}.${b}`, `${h}.${b}.${sig}.x`, `${h}.${b}.${sig.slice(0, -4)}`, "", "a.b.c", `${h}.bnVsbA.${sig}`]) assert.equal(await verify(text, HOSTS, AT, NOW), undefined, text);
  assert.ok(await verify(token, HOSTS, AT, NOW)); for (const hosts of [undefined, []]) assert.equal(await verify(token, hosts, AT, NOW), undefined);
});
test("a grant ends with its time, its key, its user and its host", async () => {
  const { grant } = (await check({}))!, [m, o] = HOSTS as [Host, Host]; assert.ok(stillGranted(grant, HOSTS, grant.until - 1)); assert.ok(!stillGranted(grant, HOSTS, grant.until));
  for (const hosts of [[o], [{ ...m, keys: [old.public] }], [{ ...m, users: ["bob"] }], [], undefined]) assert.ok(!stillGranted(grant, hosts, NOW));
});
test("settings of hosts", () => {
  const settings = (hosts: unknown) => checkSettings({ name: "sky", model: { id: "@cf/a/b", price: { input: 1, cached: 0.1, output: 2 } }, budgets: [{ window: "7d", usd: 5 }], access: { users: [{ name: "ann" }], hosts } }).access.hosts, m = HOSTS[0]!;
  assert.deepEqual(settings([m]), [m]); assert.equal(settings(undefined), undefined);
  for (const wrong of [[], {}, [{ ...m, keys: [] }], [{ ...m, keys: [key.public, key.public, key.public] }], [{ ...m, keys: ["short"] }], [{ ...m, keys: [`${key.public.slice(0, 42)}B`] }], [{ ...m, users: ["bob"] }], [{ ...m, users: [] }], [{ ...m, name: "a~b" }], [{ ...m, name: "a/b" }], [m, m], [{ ...m, secret: 1 }]]) assert.throws(() => settings(wrong), JSON.stringify(wrong));
});

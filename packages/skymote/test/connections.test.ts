import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryStore, scans } from "../../sandbox/test/sqlite.ts";
import { check, settings, type Tool } from "../src/connections/definitions.ts";
import { answer, failure } from "../src/connections/host.ts";
import { value } from "../src/connections/extension.ts";
import { Calls, SQL } from "../src/connections/calls.ts";

const tool: Tool = { name: "find", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
const server = { name: "books", serverId: "id", about: "Look up books.", tools: [tool] };
test("namespace, built-ins, both name comparisons, schemas and list limits", () => {
  for (const name of ["a_b", "A", "1", "x".repeat(21), "sandbox", "skills", "codemode"]) assert.throws(() => settings({ [name]: { from: ["a"], about: "OK" } }, ["a"]));
  check([server]);
  for (const name of ["F-ind", "f.ind", "find", "find/"]) assert.throws(() => check([{ ...server, tools: [tool, { ...tool, name }] }]));
  for (const [name, t] of [["sand", "box-read"], ["activate", "skill"], ["read", "skill-resource"]]) assert.throws(() => check([{ ...server, name: name!, tools: [{ ...tool, name: t! }] }]));
  for (const change of [{ description: "é".repeat(131072) }, { inputSchema: { type: "string" } }, { outputSchema: { type: "object", properties: { a: { $ref: "#/missing" } } } }]) assert.throws(() => check([{ ...server, tools: [{ ...tool, ...change }] }]));
  assert.throws(() => check([{ ...server, tools: Array.from({ length: 65 }, (_, i) => ({ ...tool, name: String(i) })) }]));
});

test("typed and open results, skipped blocks, malformed answers", () => {
  const typed = { ...tool, outputSchema: { type: "object", required: ["a"] } };
  assert.deepEqual(value(typed, { structuredContent: { a: 1 } }), { value: { a: 1 }, skipped: 0 });
  assert.deepEqual(value(typed, { structuredContent: {} }), { code: "unexpected_result" });
  const content = [{ type: "text", text: "ok" }, { type: "resource_link", name: "x", uri: "x:" }, { type: "resource", resource: { uri: "y:", text: "" } }, ...["image", "audio"].map(type => ({ type, data: "YQ==", mimeType: "a/b" }))];
  assert.deepEqual(value(tool, { content: [...content, { type: "new" }], structuredContent: 0 }), { value: { content, structured: 0 }, skipped: 1 });
  for (const bad of [{}, { content: [{}] }, { content: [{ type: "text" }] }]) assert.deepEqual(value(tool, bad), { code: "unexpected_result" });
});

test("only fixed codes and hints pass back through either protocol", () => {
  for (const [code, outer, inner] of [[-32002, "unreachable", "tool_error"], [-32800, "unreachable", "tool_error"], [-32603, "unreachable", "tool_error"], [-32004, "busy", "tool_error"], [-32601, "incompatible", "incompatible"], [-32602, "incompatible", "bad_arguments"], [-32022, "unreachable", "incompatible"]] as const) {
    const error = { code, message: "MARKED" };
    assert.deepEqual(answer({ error }), { code: outer });
    assert.deepEqual(answer({ result: { error } }), { code: inner });
    assert.doesNotMatch(failure(inner).message, /MARKED/);
  }
  assert.deepEqual(answer({ result: { result: { isError: true } } }), { code: "tool_error" });
  assert.deepEqual(answer({ result: {} }), { code: "unexpected_result" });
  assert.deepEqual(answer({ result: { result: { x: "é".repeat(131072) } } }), { code: "too_large" });
});

test("indexed admission counts a replay once and refuses call 101 and oversized arguments", async () => {
  const store = memoryStore(), open = () => new Calls(store, async () => ({ value: { content: [] } }));
  let calls = open();
  for (const q of Object.values(SQL)) assert.deepEqual(scans(store.db, q), [], q);
  const run = (call: number, args = {}) => calls.run(server, tool, args, { script: "s", call: String(call) }, undefined, v => value(tool, v));
  assert.deepEqual(await run(1, { x: "é".repeat(32768) }), { code: "too_large" });
  for (let i = 1; i <= 100; ++i) assert.ok("value" in await run(i));
  calls = open();
  assert.ok("value" in await run(1));
  assert.deepEqual(await run(1, { changed: true }), { code: "bad_arguments" });
  assert.deepEqual(await run(101), { code: "limit" });
});

test("stopped RPCs give back both places before they settle and never give them back twice", async () => {
  const pending: PromiseWithResolvers<{ code: "unreachable" }>[] = [];
  const calls = new Calls(memoryStore(), () => {
    const request = Promise.withResolvers<{ code: "unreachable" }>();
    pending.push(request);
    return request.promise;
  });
  const run = (call: number) => calls.run(server, tool, {}, { script: "s", call: String(call) }, undefined, v => value(tool, v));
  const wait = () => new Promise(resolve => setTimeout(resolve, 50));
  const first = [run(1), run(2)];
  await wait();
  assert.equal(pending.length, 2);
  calls.stop();
  await Promise.all(first);
  const more = [run(3), run(4), run(5)];
  try {
    await wait();
    assert.equal(pending.length, 4);
    for (const p of pending.slice(0, 2)) p.resolve({ code: "unreachable" });
    await wait();
    assert.equal(pending.length, 4);
    pending[2]!.resolve({ code: "unreachable" });
    await wait();
    assert.equal(pending.length, 5);
  } finally {
    calls.stop();
    for (const p of pending) p.resolve({ code: "unreachable" });
    await Promise.all(more);
  }
});

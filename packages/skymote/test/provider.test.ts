import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { checkPrice } from "../src/budget.ts";
import { costOf, metered, mostOf } from "../src/meter.ts";
import { PROVIDER_ID, providerOf } from "../src/provider.ts";
import type { ProviderSetting } from "../src/provider-setting.ts";

const seen: { url: string; headers: IncomingMessage["headers"]; body: any }[] = [];
/** The same answer in the words of each protocol: "hello", 100 tokens read of which 40 came from the cache, 7 written. */
const server = createServer(async (q, r) => {
  let body = ""; for await (const part of q) body += part;
  seen.push({ url: q.url!, headers: q.headers, body: JSON.parse(body) });
  r.writeHead(200, { "content-type": "text/event-stream" });
  const send = (data: object, event?: string) => r.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
  if (q.url!.endsWith("/chat/completions")) {
    send({ id: "1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }] });
    send({ id: "1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107, prompt_tokens_details: { cached_tokens: 40 } } }); r.write("data: [DONE]\n\n");
  } else if (q.url!.includes("/messages")) for (const e of [
    { type: "message_start", message: { id: "1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 50, cache_read_input_tokens: 40, cache_creation_input_tokens: 10, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }, { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }, { type: "message_stop" }]) send(e, e.type);
  r.end();
}).listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
after(() => { server.closeAllConnections(); server.close(); });

const PRICE = { input: 1, cached: 0.1, output: 10, cacheWrite: 2 }, base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
async function ask(api: ProviderSetting["api"], url: string, key: string | undefined) {
  const settled: number[] = [], models = createModels();
  models.setProvider(metered(providerOf({ api, url, secret: "MODEL_KEY", context: 100_000, reasoning: false }, "m", () => key), () => PRICE, { reserve: async () => ({ hour: 1 }), settle: async (_h, _r, actual) => { settled.push(actual); } }));
  const message = await models.stream(models.getModel(PROVIDER_ID, "m")!, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }).result();
  return { message, settled, text: message.content.map((c) => c.type === "text" ? c.text : "").join("") };
}

test("a model of another provider: the key goes along, the answer is limited, and the cost is counted", async () => {
  const chat = await ask("openai-completions", `${base}/v1`, "sk-1"); assert.equal(chat.text, "hello", JSON.stringify(chat.message)); assert.deepEqual(chat.settled, [Math.ceil(60 * 1 + 40 * 0.1 + 7 * 10)]);
  const [q] = seen.splice(0); assert.equal(q!.url, "/v1/chat/completions"); assert.equal(q!.headers.authorization, "Bearer sk-1"); assert.equal(q!.body.model, "m"); assert.equal(q!.body.max_completion_tokens ?? q!.body.max_tokens, 32_000);
  const messages = await ask("anthropic-messages", base, "sk-2"); assert.equal(messages.text, "hello", JSON.stringify(messages.message)); assert.deepEqual(messages.settled, [50 * 1 + 40 * 0.1 + 10 * 2 + 7 * 10]);
  const [m] = seen.splice(0); assert.equal(m!.url?.split("?")[0], "/v1/messages"); assert.equal(m!.headers["x-api-key"], "sk-2"); assert.equal(m!.body.max_tokens, 32_000);
});
test("without the secret nothing is sent, and the error says what to do", async () => {
  const text = await ask("openai-completions", `${base}/v1`, undefined).then((r) => `${r.message.stopReason} ${r.message.errorMessage}`, (error) => String(error));
  assert.match(text, /secrets set MODEL_KEY/); assert.equal(seen.length, 0);
});
test("prices: writing to the cache can cost more, and a model can be free", () => {
  const { cacheWrite: _, ...plain } = PRICE, usage = { input: 1, output: 1, cacheRead: 10, cacheWrite: 5 };
  assert.equal(costOf(plain, usage), 17); assert.equal(costOf(PRICE, usage), 22); assert.ok(mostOf(PRICE, "x".repeat(1000)) > mostOf(plain, "x".repeat(1000)));
  assert.equal(mostOf(checkPrice({ input: 0, cached: 0, output: 0 }), "x"), 0); assert.throws(() => checkPrice({ ...PRICE, cacheWrite: -1 })); assert.throws(() => checkPrice({ input: 1, output: 1 }));
});

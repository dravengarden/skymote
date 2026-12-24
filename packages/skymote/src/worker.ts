import type { Env } from "./env.ts";

const json = (value: unknown, status = 200) => Response.json(value, { status });
const refuse = (error: string, status = 400) => json({ error }, status);
const digest = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

/** The user a request comes from. Version 1 has one owner with one token. */
async function identify(request: Request, env: Env): Promise<string | undefined> {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
  if (!token || !env.OWNER_TOKEN) return undefined;
  return crypto.subtle.timingSafeEqual(await digest(token), await digest(env.OWNER_TOKEN)) ? env.OWNER : undefined;
}

async function body(request: Request): Promise<Record<string, unknown>> {
  if (Number(request.headers.get("content-length") ?? 0) > 2_000_000) return {};
  const value = await request.json().catch(() => undefined);
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

/**
 * GET    /sessions?after=       newest first, in pages
 * POST   /sessions              { text, instructions? }: new session with its first prompt
 * GET    /sessions/:id          entries, ?before= for older ones
 * POST   /sessions/:id          { text, steer?, operationId? }
 * PATCH  /sessions/:id          { title?, pinned? }
 * DELETE /sessions/:id
 * POST   /sessions/:id/abort
 * GET    /sessions/:id/events   WebSocket with events
 * GET    /acp                   WebSocket with the Agent Client Protocol, version 2
 * GET    /usage                 what the model cost, per budget
 */
export async function handle(request: Request, env: Env): Promise<Response> {
  const user = await identify(request, env);
  if (user === undefined) return refuse("Unauthorized", 401);
  const url = new URL(request.url), [root, id, action, ...rest] = url.pathname.split("/").slice(1), { method } = request;
  if (root === "acp" && !id) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return refuse("Expected a WebSocket", 426);
    // The object needs only the socket. The token stays here.
    return env.CONNECTION.getByName(`${user}/${crypto.randomUUID()}`).fetch("https://connection/", { headers: { upgrade: "websocket" } });
  }
  if (root === "usage" && id === undefined) return method === "GET" ? json({ budgets: await env.DIRECTORY.getByName(user).use() }) : refuse("Method not allowed", 405);
  if (root !== "sessions" || rest.length) return refuse("Not found", 404);
  const directory = env.DIRECTORY.getByName(user), session = (of: string) => env.SESSION.getByName(`${user}/${of}`);
  const prompt = async (of: string, b: Record<string, unknown>) => {
    const result = await session(of).prompt(String(b["text"]), {
      operationId: typeof b["operationId"] === "string" ? b["operationId"].slice(0, 100) : crypto.randomUUID(), steer: b["steer"] === true,
      ...(typeof b["instructions"] === "string" ? { instructions: b["instructions"].slice(0, 20_000) } : {}) });
    return "refused" in result ? refuse(result.refused, 409) : json({ id: of, ...result }, 202);
  };

  if (!id) {
    if (method === "GET") return json(await directory.page(url.searchParams.get("after") ?? undefined));
    if (method !== "POST") return refuse("Method not allowed", 405);
    const b = await body(request);
    if (typeof b["text"] !== "string" || !b["text"].trim()) return refuse("`text` is missing");
    const created = (await directory.create(b["text"].trim().split("\n")[0]!.slice(0, 80))).id, response = await prompt(created, b);
    if (!response.ok) await directory.delete(created); // refused, for example by the budget: leave no empty session
    return response;
  }
  // Nothing reaches a session that does not exist: a request to it would create it again.
  const info = await directory.get(id);
  if (!info) return refuse("No such session", 404);
  if (action === "events" && method === "GET") return session(id).fetch(request);
  if (action === "abort" && method === "POST") { await session(id).abort(); return json({ id }); }
  if (action) return refuse("Not found", 404);
  if (method === "GET") return json({ ...info, ...(await session(id).entries(Number(url.searchParams.get("before")) || undefined)) });
  if (method === "POST") { const b = await body(request); return typeof b["text"] === "string" ? prompt(id, b) : refuse("`text` is missing"); }
  if (method === "DELETE") { await directory.delete(id); return json({ id }); }
  if (method === "PATCH") {
    const b = await body(request);
    if (typeof b["title"] === "string") await directory.rename(id, b["title"]);
    if (typeof b["pinned"] === "boolean") await directory.pin(id, b["pinned"]);
    return json(await directory.get(id));
  }
  return refuse("Method not allowed", 405);
}

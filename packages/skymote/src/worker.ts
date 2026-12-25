import { ask, enroll, granted, identify, type Holder } from "./access.ts";
import type { Env } from "./env.ts";
import { scopeOf } from "./host.ts";
import { treasuryOf } from "./treasury.ts";

const json = (value: unknown, status = 200) => Response.json(value, { status });
const refuse = (error: string, status = 400) => json({ error }, status);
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
 * GET    /acp                   WebSocket with the Agent Client Protocol, version 2
 * GET    /status                who is asking, the release, and what the model cost, per budget
 * GET    /machines              who has access
 * DELETE /machines/:name        end the access of a machine
 * POST   /enroll                a new machine with its own token; see `skymote machines add`
 *
 * With the token of a host, only for the session that it names:
 * GET    /acp
 * POST   /host/session          what it may spend and has spent, after this token
 * DELETE /host/session          the same, and all its conversations are deleted
 */
export async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url), [root, id, action, ...rest] = url.pathname.split("/").slice(1), { method } = request;
  if (root === "enroll" && id === undefined && method === "POST") {
    const machine = await enroll(request, env);
    return machine ? json({ name: machine.name, expiresAt: machine.expiresAt }) : refuse("Unauthorized", 401);
  }
  const connect = (name: string, holder: Holder) => request.headers.get("upgrade")?.toLowerCase() !== "websocket" ? refuse("Expected a WebSocket", 426)
    // The token stays here. The object only has to know whom to ask about.
    : env.CONNECTION.getByName(`${name}/${crypto.randomUUID()}`).fetch("https://connection/", { headers: { upgrade: "websocket", "skymote-holder": JSON.stringify(holder) } });
  const host = await granted(request, env);
  if (host) {
    const scope = scopeOf(host.grant), { rev, spend } = host.allowance, hosted = root === "host" && id === "session" && action === undefined;
    if (!hosted && !(root === "acp" && !id)) return refuse("The token of a host is only for /acp and /host/session", 403);
    if (hosted && method !== "POST" && method !== "DELETE") return refuse("Method not allowed", 405);
    const figures = await treasuryOf(env).allow(scope, rev, spend);
    if (!hosted) return connect(scope, { grant: host.grant });
    if (method === "DELETE") await env.DIRECTORY.getByName(scope).deleteAll();
    return json(figures);
  }
  let caller;
  try { caller = await identify(request, env); } catch (error) { console.error("access", error); return refuse("It is not known who has access. Try again", 503); }
  if (!caller) return refuse("Unauthorized", 401);
  const { user } = caller;
  if (root === "acp" && !id) return connect(user, { machine: caller.machine });
  if (root === "status" && id === undefined) return method !== "GET" ? refuse("Method not allowed", 405)
    : json({ user, machine: caller.name ?? null, expiresAt: caller.expiresAt ?? null, release: env.RELEASE ?? null, model: env.MODEL, budgets: await treasuryOf(env).use() });
  if (root === "machines" && action === undefined) {
    if (id === undefined) {
      if (method !== "GET") return refuse("Method not allowed", 405);
      const [machines, ownerUsedAt] = await Promise.all([ask(env, (a) => a.list(user)), ask(env, (a) => a.ownerUsed())]);
      return json({ machines: machines.map(({ user: _, id, ...m }) => ({ ...m, current: id === caller.machine })), ownerToken: env.OWNER_TOKEN ? { usedAt: ownerUsedAt } : null });
    }
    if (method !== "DELETE") return refuse("Method not allowed", 405);
    return await ask(env, (a) => a.revoke(user, id)) ? json({ name: id }) : refuse("No such machine", 404);
  }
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

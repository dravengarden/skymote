import { DurableObject } from "cloudflare:workers";
import { withDeadline } from "@skymote/sandbox";
import type { Env } from "./env.ts";
import { isHostToken, scopeOf, stillGranted, verify, type Grant, type Granted } from "./host.ts";
import { ENROLL, MACHINE_NAME, Machines, TOKEN, type Enrollment, type Machine } from "./machines.ts";

/** Who has access. One object per deployment. */
export class Access extends DurableObject<Env> {
  #machines?: Machines;
  protected get machines() { return (this.#machines ??= new Machines(this.ctx.storage)); }
  add(id: string, enrollment: Enrollment, days: number): Machine | null { return this.machines.add(id, enrollment, days) ?? null; }
  check(id: string, hash: string): Machine | null { return this.machines.check(id, hash) ?? null; }
  still(id: string): Machine | null { return this.machines.still(id) ?? null; }
  list(user: string): Machine[] { return this.machines.list(user); }
  revoke(user: string, name: string): boolean { return this.machines.revoke(user, name); }
  /** The old token of the owner is still in use. */
  sawOwner() { const kv = this.ctx.storage.kv; if (Date.now() - (kv.get<number>("ownerUsed") ?? 0) > 3_600_000) kv.put("ownerUsed", Date.now()); }
  ownerUsed(): number | null { return this.ctx.storage.kv.get<number>("ownerUsed") ?? null; }
}

/** Who is at the other end of a connection. It is kept with the socket, and asked about again and again. */
export type Holder = { readonly machine: string } | { readonly grant: Grant };
/** Who calls. `machine` is what `still` is asked about later; `name` and `expiresAt` are missing for the old token of the owner. */
export type Caller = { user: string; machine: string; name?: string; expiresAt?: number };

const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const OWNER = "owner-";
/** Changes with the token, so that a replaced one ends its connections. */
const ownerId = (hash: Uint8Array) => OWNER + hex(hash).slice(0, 16);

/** Ask `Access`. It may just have restarted, so it gets a second chance. After that this fails, and nobody gets in. */
export async function ask<T>(env: Env, work: (access: DurableObjectStub<Access>) => Promise<T>): Promise<T> {
  const once = () => withDeadline(5000, undefined, "access", () => work(env.ACCESS.getByName("access")));
  try { return await once(); } catch { return once(); }
}
const bearer = (request: Request) => request.headers.get("authorization")?.match(/^Bearer (\S{1,2000})$/)?.[1];
const callerOf = (env: Env, machine: Machine | null): Caller | undefined =>
  machine && machine.user === env.OWNER ? { user: machine.user, machine: machine.id, name: machine.name, expiresAt: machine.expiresAt } : undefined;

/** Who a request comes from, or nobody. */
export async function identify(request: Request, env: Env): Promise<Caller | undefined> {
  const token = bearer(request);
  if (!token) return undefined;
  const hash = await digest(token), id = token.match(TOKEN)?.[1];
  if (id) return callerOf(env, await ask(env, (access) => access.check(id, hex(hash))));
  if (!env.OWNER_TOKEN || !crypto.subtle.timingSafeEqual(hash, await digest(env.OWNER_TOKEN))) return undefined;
  await ask(env, (access) => access.sawOwner()).catch((error) => console.error("owner", error)); // only for the list
  return { user: env.OWNER, machine: ownerId(hash) };
}
/** The host's token in a request, if there is one and it is good. */
export async function granted(request: Request, env: Env): Promise<Granted | undefined> {
  const token = bearer(request);
  return token && isHostToken(token) ? verify(token, env.HOSTS, new URL(request.url).origin) : undefined;
}
/** Whether a caller from before still has access to the objects of `user`. */
export async function still(env: Env, user: string, holder: Holder): Promise<boolean> {
  if ("grant" in holder) return scopeOf(holder.grant) === user && stillGranted(holder.grant, env.HOSTS);
  const { machine } = holder;
  if (user !== env.OWNER) return false;
  if (machine.startsWith(OWNER)) return Boolean(env.OWNER_TOKEN) && ownerId(await digest(env.OWNER_TOKEN!)) === machine;
  return (await ask(env, (access) => access.still(machine)))?.user === user;
}

/** Make a machine out of its token, if somebody with the Cloudflare account has announced it. */
export async function enroll(request: Request, env: Env): Promise<Machine | undefined> {
  const token = bearer(request), id = token?.match(TOKEN)?.[1], secret = id && (env as unknown as Record<string, unknown>)[ENROLL + id];
  if (!token || !id || typeof secret !== "string") return undefined;
  const { user, name, hash, until } = JSON.parse(secret) as Enrollment;
  if (user !== env.OWNER || typeof name !== "string" || !MACHINE_NAME.test(name) || typeof until !== "number" || Date.now() >= until || hash !== hex(await digest(token))) return undefined;
  const days = env.TOKEN_DAYS ?? 90;
  return await ask(env, (access) => access.add(id, { user, name, hash, until }, days)) ?? undefined;
}

/**
 * A host is a service, such as Matrix, that lets its own users use Skymote and says how much they may spend. It signs a token
 * for each of its sessions. Nothing is stored about tokens; what they allow to spend is in `Treasury`.
 */
export type Host = { readonly name: string; /** Ed25519, 32 bytes as base64url. Two at most, to change them. */ readonly keys: readonly string[]; readonly users: readonly string[] };
/** What remains of a token on a connection. */
export type Grant = { readonly host: string; readonly user: string; readonly sid: string; readonly key: string; readonly audience: string; readonly until: number };
export type Allowance = { readonly rev: number; /** What may be spent in total, in millionths of a dollar. */ readonly spend: number };
export type Granted = { readonly grant: Grant; readonly allowance: Allowance };

export const SID = /^[A-Za-z0-9_-]{1,64}$/;
const LONGEST_S = 15 * 60, SKEW_S = 60;

/** Names all objects of one session of a host. Names of hosts and users have no `~` or `/`, so nobody else's objects can be called that. */
export const scopeOf = (grant: Pick<Grant, "host" | "user" | "sid">) => `${grant.host}~${grant.user}~${grant.sid}`;
export const isHosted = (scope: string) => scope.includes("~");

const bytes = (text: string) => { try { return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)); } catch { return undefined; } };
const json = (text: string): Record<string, unknown> | undefined => {
  const data = bytes(text);
  try { const value: unknown = data && JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)); return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; } catch { return undefined; }
};
const whole = (value: unknown, least: number): value is number => Number.isSafeInteger(value) && (value as number) >= least;

/** Tokens of machines have no dots. */
export const isHostToken = (token: string) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token);

/** What a token allows, or nothing if anything about it is not right. */
export async function verify(token: string, hosts: readonly Host[] | undefined, audience: string, now = Date.now()): Promise<Granted | undefined> {
  if (!hosts?.length || token.length > 2000 || !isHostToken(token)) return undefined;
  const [head, body, sign] = token.split(".") as [string, string, string], header = json(head), claims = json(body), signature = bytes(sign);
  // The algorithm is ours to choose. `crit` names something that has to be understood.
  if (!header || !claims || signature?.length !== 64 || header["alg"] !== "EdDSA" || "crit" in header) return undefined;
  const host = hosts.find((h) => h.name === claims["iss"]);
  if (!host) return undefined;
  let signed: string | undefined;
  for (const key of host.keys) {
    const raw = bytes(key);
    if (raw?.length === 32 && await crypto.subtle.verify("Ed25519", await crypto.subtle.importKey("raw", raw, "Ed25519", false, ["verify"]), signature, new TextEncoder().encode(`${head}.${body}`))) { signed = key; break; }
  }
  const { aud, sub, sid, rev, spend, iat, exp } = claims, seconds = now / 1000;
  if (signed === undefined || aud !== audience || typeof sub !== "string" || !host.users.includes(sub) || typeof sid !== "string" || !SID.test(sid) || !whole(rev, 1) || !whole(spend, 0) || !whole(iat, 0) || !whole(exp, 0)) return undefined;
  if (exp <= seconds || iat > seconds + SKEW_S || exp <= iat || exp - iat > LONGEST_S) return undefined;
  return { grant: { host: host.name, user: sub, sid, key: signed, audience, until: exp * 1000 }, allowance: { rev, spend } };
}
/** Whether a token from before is still good. Its host, key and user may have been taken out meanwhile. */
export const stillGranted = (grant: Grant, hosts: readonly Host[] | undefined, now = Date.now()) =>
  now < grant.until && Boolean(hosts?.some((h) => h.name === grant.host && h.keys.includes(grant.key) && h.users.includes(grant.user)));

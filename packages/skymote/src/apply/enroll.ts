import { randomBytes } from "node:crypto";
import { ENROLL, ENROLL_MS, MACHINE_NAME, type Enrollment } from "../machines.ts";
import { EXIT, Problem } from "../problem.ts";
import type { Secrets } from "./cloud.ts";
import { sha256 } from "./directory.ts";

/** The id begins with the time, so that what an interrupted run has left can be recognised. */
export const newToken = (now = Date.now()) => {
  const id = Math.floor(now / 1000).toString(16).padStart(8, "0") + randomBytes(8).toString("hex");
  return { id, token: `skm_${id}_${randomBytes(32).toString("base64url")}` };
};
const forgotten = (secret: string, now: number) => /^ENROLL_[0-9a-f]{24}$/.test(secret) && Number.parseInt(secret.slice(ENROLL.length, ENROLL.length + 8), 16) * 1000 + ENROLL_MS < now;

/**
 * Give a machine access. The right to do that is the right to set secrets of the Worker: the digest of a new token is put there
 * for a moment, and the token itself then claims it.
 */
export async function addMachine(cloud: Secrets, to: { worker: string; url: string; user: string; name: string }, say: (text: string) => void, wait = { ms: 90_000, pause: 2000 }): Promise<{ token: string; expiresAt: number }> {
  if (!MACHINE_NAME.test(to.name)) throw new Problem("usage", `This is not a name for a machine: ${JSON.stringify(to.name)}`, { exit: EXIT.usage, hint: "Use letters, digits, `.`, `_` and `-`, at most 64" });
  const { id, token } = newToken(), secret = ENROLL + id;
  say(`Announcing ${to.name} to ${to.worker}`);
  try {
    await cloud.putSecret(to.worker, secret, JSON.stringify({ user: to.user, name: to.name, hash: sha256(token), until: Date.now() + ENROLL_MS } satisfies Enrollment));
    let last = "";
    for (const end = Date.now() + wait.ms; Date.now() < end; await new Promise((r) => setTimeout(r, wait.pause))) {
      // Until the secret has arrived everywhere the answer is 401. Repeating this does no harm.
      try {
        const response = await fetch(`${to.url}/enroll`, { method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
        if (response.ok) return { token, expiresAt: (await response.json() as { expiresAt: number }).expiresAt };
        last = `HTTP ${response.status}`;
      } catch (error) { last = error instanceof Error ? error.message : String(error); }
    }
    throw new Problem("not_enrolled", `${to.url} did not accept the new machine (${last})`, { hint: `Check that ${to.url} is the address of the Worker ${to.worker}, and that this version of Skymote is deployed` });
  } finally {
    try { for (const left of await cloud.secrets(to.worker)) if (left === secret || forgotten(left, Date.now())) await cloud.removeSecret(to.worker, left); }
    catch (error) { say(`The secret ${secret} could not be deleted. It is of no use after 10 minutes. ${error instanceof Error ? error.message : String(error)}`); }
  }
}

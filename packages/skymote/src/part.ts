import type { Extension } from "@earendil-works/pi-durable";
import { toCodemodeIdentifier } from "@earendil-works/pi-codemode/names";
import type { Env } from "./env.ts";

/** What a part gets to know about the session it is made for. The alarm and the deletion of the storage stay with the session. */
export interface PartSession {
  readonly env: Env;
  readonly user: string;
  readonly store: Pick<DurableObjectStorage, "sql" | "kv" | "transactionSync">;
  /** The files of a skill, without its SKILL.md. */
  loadSkill(name: string, signal: AbortSignal): Promise<{ path: string; data: Uint8Array }[]>;
}
/** An extension of Pi that can also follow the life of the session. */
export type PartExtension = Extension & {
  /** A run begins, or goes on after a restart. */
  onRun?(): void;
  /** A run has ended, also with an error. */
  onIdle?(): void;
  /**
   * The session is being deleted. It can be called again, also in an object that has just started. If it throws, the session's
   * data stays and the deletion is repeated later, so catch what may be left behind.
   */
  onDelete?(): Promise<void>;
};
/** Something the agent can do. It is made once for each object of a session, so its calls can share what it keeps in memory. */
export type Part = PartExtension | ((session: PartSession) => PartExtension);

export const partsFor = (parts: readonly Part[], session: PartSession): PartExtension[] => parts.map((part) => typeof part === "function" ? part(session) : part);

/** Scripts see all functions side by side. Two that become the same in JavaScript would stop every script, and a part must not replace what the session needs. */
export function checkParts(parts: readonly PartExtension[], hosts: readonly string[] = []) {
  const names = new Set(["skymote", "skymote.limits", "skymote.host", "codemode"]), used = new Map<string, string>([["codemode", "Skymote"], ["activate_skill", "Skymote"], ["read_skill_resource", "Skymote"]]);
  for (const part of parts) {
    if (names.has(part.name)) throw new Error(`There are two parts called "${part.name}", or the name belongs to Skymote`);
    names.add(part.name);
    for (const { name } of part.tools ?? []) {
      const key = toCodemodeIdentifier(name), other = used.get(key) ?? hosts.find((host) => name.startsWith(`${host}__`));
      if (other !== undefined) throw new Error(`The function "${name}" of "${part.name}" has the same name as one of "${other}"`);
      used.set(key, part.name);
    }
  }
}

/** Tell all parts. One that fails does not keep the others, or the run, from going on. */
export function tell(parts: readonly PartExtension[], what: "onRun" | "onIdle") {
  for (const part of parts) try { part[what]?.(); } catch (error) { console.error(`${what} of ${part.name}`, error); }
}

import { comparableName, toCodemodeIdentifier } from "@earendil-works/pi-codemode/names";
import { compile } from "@earendil-works/pi-schema";

export type HostTools = Record<string, { from: string[]; about: string }>;
export type Tool = { name: string; description?: string; inputSchema: Record<string, unknown>; outputSchema?: Record<string, unknown>; annotations: { readOnlyHint: true } };
export type Server = { name: string; serverId: string; about: string; tools: Tool[] };
export type Offer = { client: string; servers: Server[] };
export const object = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
export const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
export const MAX_ANSWER = 256 * 1024;

export function settings(value: unknown, hosts: string[]): HostTools {
  if (!object(value) || !Object.keys(value).length) throw new Error("hostTools needs a named server");
  for (const [name, v] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9]{0,19}$/.test(name) || ["sandbox", "skills", "codemode"].includes(name)) throw new Error("Invalid or reserved hostTools name");
    if (!object(v) || Object.keys(v).some(k => k !== "from" && k !== "about") ||
        typeof v.about !== "string" || !v.about.trim() || /[\r\n]/.test(v.about) ||
        !Array.isArray(v.from) || !v.from.length || !v.from.every(h => hosts.includes(h)) || new Set(v.from).size !== v.from.length)
      throw new Error("hostTools needs one line about the server and a list from access.hosts");
  }
  return value;
}

export const BUILT_INS: ReadonlySet<string> = new Set(["codemode", "activate_skill", "read_skill_resource", "sandbox_create", "sandbox_exec", "sandbox_read", "sandbox_write", "sandbox_install_skill", "sandbox_list", "sandbox_destroy"]);

export function check(servers: Server[]) {
  const used = new Set<string>();
  function add(name: string) {
    for (const key of ["id:" + toCodemodeIdentifier(name), "name:" + comparableName(name)]) {
      if (used.has(key)) throw new Error("Ambiguous function");
      used.add(key);
    }
  }
  for (const name of BUILT_INS) add(name);
  if (bytes(servers) > MAX_ANSWER) throw new Error("Too many definitions");
  for (const server of servers) {
    if (!Array.isArray(server.tools) || server.tools.length > 64) throw new Error("Invalid tool list");
    for (const t of server.tools) {
      if (typeof t?.name !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(t.name) || t.annotations?.readOnlyHint !== true ||
          (t.description !== undefined && typeof t.description !== "string")) throw new Error("Expected a read-only tool");
      add(server.name + "__" + t.name);
      for (const schema of [t.inputSchema, ...(t.outputSchema === undefined ? [] : [t.outputSchema])]) {
        if (!object(schema) || schema.type !== "object") throw new Error("Expected an object schema");
        compile(schema);
      }
    }
  }
}

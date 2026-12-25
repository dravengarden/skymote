import type { McpMessageParams, McpServerAcpDeclaration } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { bytes, MAX_ANSWER, object, type HostTools } from "./definitions.ts";

export type Declaration = McpServerAcpDeclaration;
export function declarations(value: unknown, allowed: HostTools): Declaration[] {
  const ids = new Set<string>(), names = new Set<string>();
  if (!Array.isArray(value)) throw new Error("Expected a list");
  for (const s of value) {
    if (s?.type !== "acp" || typeof s.name !== "string" || !Object.hasOwn(allowed, s.name) || names.has(s.name) ||
        typeof s.serverId !== "string" || !s.serverId || ids.has(s.serverId)) throw new Error("Server not allowed");
    names.add(s.name); ids.add(s.serverId);
  }
  return value;
}

export function request(id: string, serverId: string, call?: { sessionId: string; name: string; args: unknown }) {
  const params: McpMessageParams = {
    serverId, requestId: id, method: call ? "tools/call" : "tools/list",
    ...(call && { sessionId: call.sessionId }),
    params: { ...(call && { name: call.name, arguments: call.args }),
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
  };
  return { id, method: "mcp/message", params };
}

const hints = {
  unreachable: "Try again when the host is connected", timeout: "Try again later", busy: "Try again later",
  refused: "Ask the user for access", incompatible: "Start a new run with current definitions",
  bad_arguments: "Change the arguments", tool_error: "Try other arguments", limit: "Start another script",
  too_large: "Ask for less data", unexpected_result: "Check the tool definition before trying again",
};
export type Code = keyof typeof hints;
export type Reply = { code: Code } | { value: Record<string, any> };
export const failure = (code: Code) => new Error(code + ": " + hints[code]);

export function answer(message: Record<string, any>): Reply {
  try {
    if (bytes(message) > MAX_ANSWER) return { code: "too_large" };
    if (message.error) {
      const c = message.error.code;
      return { code: c === -32004 ? "busy" : c === -32601 || c === -32602 ? "incompatible" : "unreachable" };
    }
    const inner = message.result;
    if (inner?.error) {
      const c = inner.error.code;
      return { code: c === -32601 || c === -32022 ? "incompatible" : c === -32602 ? "bad_arguments" : "tool_error" };
    }
    if (!object(inner?.result)) return { code: "unexpected_result" };
    return inner.result.isError === true ? { code: "tool_error" } : { value: inner.result };
  } catch { return { code: "unexpected_result" }; }
}

import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { object, type Server, type Tool } from "./definitions.ts";
import type { Calls, Result } from "./calls.ts";
import { failure } from "./host.ts";

const open = { type: "object", required: ["content"], properties: { content: { type: "array", items: { type: "object" } }, structured: {} } };
export function value(tool: Tool, result: Record<string, any>): Result {
  const bad = { code: "unexpected_result" } as const;
  try {
    if (result.isError !== undefined && result.isError !== false) return bad;
    if (tool.outputSchema) return compile(tool.outputSchema).check(result.structuredContent) ? { value: result.structuredContent, skipped: 0 } : bad;
    if (!Array.isArray(result.content)) return bad;
    const content = [];
    for (const block of result.content) {
      if (!object(block) || typeof block.type !== "string") return bad;
      switch (block.type) {
        case "text": if (typeof block.text !== "string") return bad; break;
        case "image": case "audio": if (typeof block.data !== "string" || typeof block.mimeType !== "string") return bad; break;
        case "resource_link": if (typeof block.uri !== "string" || typeof block.name !== "string") return bad; break;
        case "resource": if (typeof block.resource?.uri !== "string" || (typeof block.resource.text !== "string" && typeof block.resource.blob !== "string")) return bad; break;
        default: continue;
      }
      content.push(block);
    }
    return { value: { content, ...("structuredContent" in result && { structured: result.structuredContent }) }, skipped: result.content.length - content.length };
  } catch { return bad; }
}

export function extension(servers: Server[], calls: Calls): Extension {
  return {
    name: "skymote.host",
    sections: servers.length ? [{ key: "host_tools", render: () => servers.map(s => s.name + "__*: " + s.about).join("\n") }] : [],
    tools: servers.flatMap(s => s.tools.map((t): ToolRegistration<any> => ({
      name: s.name + "__" + t.name, description: t.description ?? t.name, parameters: t.inputSchema,
      structuredOutputSchema: t.outputSchema ?? open, callers: ["tools"], replay: "safe",
      // Pi's default validation error prints the arguments. Check first and replace it.
      prepareArguments(args) {
        if (!object(args)) throw failure("bad_arguments");
        try {
          return validateToolArguments({ name: t.name, description: "", parameters: t.inputSchema },
            { type: "toolCall", id: "", name: t.name, arguments: args });
        } catch { throw failure("bad_arguments"); }
      },
      async execute(args, api, context) {
        const owner = (await api.getTask(api.taskId, context))?.owner;
        if (owner === undefined) throw failure("refused");
        const result = await calls.run(s, t, args, { script: String(owner), call: String(api.taskId) }, context.abortSignal, r => value(t, r))
          .catch(() => { throw failure("unreachable"); });
        if ("code" in result) throw failure(result.code);
        return { output: [{ type: "text", text: JSON.stringify(result.value) }], structuredOutput: result.value as any };
      },
    }))),
  };
}

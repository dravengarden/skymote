import { arr, int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { renderToolSample } from "@earendil-works/pi-codemode/declarations";
import type { Context } from "@earendil-works/chord/context";
import type { Extension, ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import type { CallId, Sandboxes } from "@skymote/sandbox";

const ID = str({ description: "sandbox id" });
const PATH = str({ description: "relative path" });

/** A function scripts can call. The model itself is never offered it. */
function scriptTool<P extends object>(name: string, description: string, parameters: P, output: object, run: (args: Static<P>, at: CallId, signal: AbortSignal | undefined) => Promise<unknown>): ToolRegistration<any> {
  return {
    name, description, parameters, structuredOutputSchema: output, callers: ["tools"], replay: "safe",
    async execute(args: unknown, api: ToolExecutionApi, context: Context) {
      // Task ids stay the same when the call runs again after a restart, and are never reused in a session.
      const owner = (await api.getTask(api.taskId, context))?.owner;
      if (owner === undefined) throw new Error("Only a script can call this");
      const value = (await run(args as Static<P>, { script: String(owner), call: String(api.taskId) }, context.abortSignal)) as any;
      return { output: [{ type: "text", text: JSON.stringify(value) }], structuredOutput: value };
    },
  };
}

/** The files of a skill, without its SKILL.md. */
export type LoadSkill = (name: string, signal: AbortSignal) => Promise<{ path: string; data: Uint8Array }[]>;

export function sandboxExtension(boxes: Sandboxes, loadSkill: LoadSkill): Extension {
  const status = { type: "string", enum: ["available", "unavailable", "unknown"] };
  const tools = [
    scriptTool("sandbox_create", "Create a sandbox, or return it if it exists.", obj({ id: str({ description: "your name for it: a-z, 0-9, -" }), from: opt(str({ description: "pool; default: the first one of sandbox_list()" })) }),
      obj({ id: str() }), (a, at, s) => boxes.create(at, a, s)),
    scriptTool("sandbox_exec", "Run a shell command and wait for its end. A failed command resolves too: check exitCode.",
      obj({ id: ID, command: str(), cwd: opt(PATH), timeout_ms: opt(int({ description: "default 120000, at most 600000" })) }),
      obj({ exitCode: int(), stdout: str(), stderr: str(), stopped: opt(str({ description: "why it was ended early: timeout, memory, output or lost" })) }),
      ({ timeout_ms, ...a }, at, s) => boxes.exec(at, { ...a, ...(timeout_ms === undefined ? {} : { timeoutMs: timeout_ms }) }, s)),
    scriptTool("sandbox_read", "Read a text file of at most 256 KiB.", obj({ id: ID, path: PATH }), obj({ content: str() }), async (a, at, s) => ({ content: await boxes.read(at, a, s) })),
    scriptTool("sandbox_write", "Write a text file and its directories.", obj({ id: ID, path: PATH, content: str() }), obj({ bytes: int() }), (a, at, s) => boxes.write(at, a, s)),
    scriptTool("sandbox_install_skill", "Copy the files of a skill into a sandbox, to run its scripts there.", obj({ id: ID, name: str({ description: "name of the skill" }) }),
      obj({ path: str({ description: "directory in the sandbox" }), files: arr(str()) }), (a, at, s) => boxes.install(at, { id: a.id, to: `.skills/${a.name}` }, (signal) => loadSkill(a.name, signal), s)),
    scriptTool("sandbox_list", "This session's sandboxes, and the pools new ones can come from.", obj({}),
      obj({ sandboxes: arr(obj({ id: str(), from: str(), status: status as never })), pools: arr(obj({ from: str(), about: str(), free: int() })) }), (_a, at, s) => boxes.list(at, s)),
    scriptTool("sandbox_destroy", "Delete a sandbox and its files.", obj({ id: ID }), obj({ id: str() }), (a, at, s) => boxes.destroy(at, a, s)),
  ];
  const types = tools.map((t) => renderToolSample({ name: t.name, description: t.description, inputSchema: t.parameters, outputSchema: t.structuredOutputSchema as Record<string, unknown> })).join("\n");
  return {
    name: "skymote.sandbox", tools,
    namespace: { name: "sandbox", description: "Files and commands. Its functions are described in sandbox_functions." },
    sections: [{ key: "sandbox_functions", render: () => types }],
  };
}

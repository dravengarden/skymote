import { arr, int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { renderToolSample } from "@earendil-works/pi-codemode/declarations";
import type { Context } from "@earendil-works/chord/context";
import { hook, ToolTask, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { Sandboxes, withDeadline, type CallId, type Pool } from "@skymote/sandbox";
import type { Env } from "./env.ts";
import type { PartExtension, PartSession } from "./part.ts";
import { poolsOf } from "./pools.ts";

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

export const SANDBOX_PART = "skymote.sandbox";
const DESTROY_MS = 30_000;

/** Sandboxes as a part like any other: the session knows nothing about them. */
export const sandbox = ({ pools = poolsOf }: { pools?: (env: Env) => Record<string, Pool> } = {}) => ({ env, user, store, loadSkill }: PartSession): PartExtension => {
  if (env.SANDBOXES === "off") return { name: `${SANDBOX_PART}.off` }; // the deployment has no place for them
  const boxes = new Sandboxes({ store, pools: pools(env), principal: user });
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
    name: SANDBOX_PART, tools,
    namespace: { name: "sandbox", description: "Files and commands. Its functions are described in sandbox_functions." },
    sections: [{ key: "sandbox_functions", render: () => types }],
    hooks: [hook(ToolTask, { afterTool: async (call, _result, api) => { if (call.name === "codemode" && !call.parent) await boxes.endScript(String(api.taskId)); return undefined; } })],
    onRun: () => boxes.prepare(), // the model needs longer than the connection
    onIdle: () => boxes.release(),
    // What cannot be destroyed does not prevent the deletion: machines remove sandboxes nobody uses by themselves.
    onDelete: () => withDeadline(DESTROY_MS, undefined, "sandboxes", async () => { const left = await boxes.destroyAll(); if (left.length) console.error("erase: sandboxes left to their machine", left.length); })
      .catch((error) => console.error("erase: sandboxes", error)),
  };
};

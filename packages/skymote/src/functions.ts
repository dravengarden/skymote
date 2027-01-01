import { withDeadline } from "@skymote/sandbox";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import type { Env } from "./env.ts";
import { newId } from "./id.ts";
import type { Part, PartExtension, PartSession } from "./part.ts";

const CALL_MS = 120_000;

/** What a function gets besides its input. */
export interface Call {
  /** The bindings, variables and secrets of the Worker. */
  readonly env: Env & Record<string, any>;
  /** Such as `op-7m3kq9x2td`. It stays the same when the call is repeated, so other services can use it as an idempotency key. */
  readonly id: string;
  /** Aborted when the time is over or the script has ended. */
  readonly signal: AbortSignal;
}
export interface Fn<Input = any> {
  readonly description: string;
  /** JSON Schema of an object. Without it the function takes no input. */
  readonly input?: Record<string, unknown>;
  /** JSON Schema of the result. Without it the model is only told that it is JSON. */
  readonly output?: Record<string, unknown>;
  /** `safe`: run again after an interruption. Otherwise the script gets an error, because nobody knows whether it has happened. */
  readonly replay?: "safe";
  /** Two minutes, if it is not given. */
  readonly timeoutMs?: number;
  /** The result has to be JSON. */
  run(input: Input, call: Call): unknown;
}
export const fn = <Input = any>(definition: Fn<Input>): Fn<Input> => definition;

/** What a call keeps before it starts. If it is there already, the call was interrupted. */
type Begun = { id: string; release: string | null };

/** Functions for scripts: `functions("shop", "Orders and stock.", { orders: fn({ ... }) })` is called as `tools.shop__orders({ ... })`. */
export function functions(name: string, about: string, all: Record<string, Fn>): Part {
  if (!/^[a-z][a-z0-9]{0,19}$/.test(name) || ["sandbox", "skills", "codemode", "skymote"].includes(name)) throw new Error(`"${name}" cannot be the name of a set of functions: use a-z and 0-9, and not a name of Skymote`);
  for (const key of Object.keys(all)) if (!/^[a-z][a-zA-Z0-9]*(_[a-zA-Z0-9]+)*$/.test(key) || key.length > 40) throw new Error(`"${name}.${key}" is not a good name for a function: use letters, digits and single _`);
  const part = ({ env }: PartSession): PartExtension => {
    const release = env.RELEASE ?? null;
    return {
      name: `functions.${name}`, namespace: { name, description: about },
      tools: Object.entries(all).map(([key, f]): ToolRegistration<any> => {
        const tool = `${name}__${key}`;
        return {
          name: tool, description: f.description, parameters: f.input ?? { type: "object", properties: {}, additionalProperties: false }, structuredOutputSchema: f.output ?? {}, callers: ["tools"],
          replay: "safe", // for Pi, so that an interrupted call comes back here
          async execute(input: unknown, api: ToolExecutionApi, context: Context) {
            const begun = await api.memo<Begun>("skymote.call", context);
            // Another release may take other arguments, so there even a safe function is not repeated.
            if (begun && (f.replay !== "safe" || begun.release !== release)) throw new Error(`${tool} was interrupted, and it is not known whether it has happened. Its id was ${begun.id}`);
            const { id } = begun ?? await api.memo<Begun>("skymote.call", { id: newId("op"), release }, context);
            const value = await withDeadline(f.timeoutMs ?? CALL_MS, context.abortSignal, tool, async (signal) => f.run(input, { env: env as Call["env"], id, signal }));
            const text = JSON.stringify(value) ?? "null";
            return { output: [{ type: "text", text }], structuredOutput: JSON.parse(text) };
          },
        };
      }),
    };
  };
  return Object.defineProperty(part, "name", { value: `functions.${name}` }); // so that `defineAgent` finds two with the same name
}

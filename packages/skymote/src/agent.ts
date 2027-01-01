import type { Part } from "./part.ts";

/** What the agent is. Everything that is left out is as in an agent without any code. */
export interface Agent {
  /** Who the agent is and what it is for. It replaces the built-in role; the rules for scripts stay. */
  readonly prompt?: string;
  /** What the agent can do. Without it: sandboxes, if `skymote.jsonc` has any. */
  readonly parts?: readonly Part[];
  readonly limits?: {
    /** How long one script may take. */
    readonly scriptMs?: number;
    /** How much of a script's output the model reads, in tokens. */
    readonly scriptOutputTokens?: number;
  };
}
export function defineAgent(agent: Agent): Agent {
  for (const key of Object.keys(agent)) if (!["prompt", "parts", "limits"].includes(key)) throw new Error(`An agent has no \`${key}\``);
  if (agent.prompt !== undefined && !agent.prompt.trim()) throw new Error("The prompt is empty. Leave it out for the built-in one");
  for (const [key, value] of Object.entries(agent.limits ?? {})) if (!["scriptMs", "scriptOutputTokens"].includes(key) || !Number.isInteger(value) || value < 1) throw new Error(`\`limits.${key}\` is not a limit, or not a whole number above 0`);
  // Found here, a mistake stops the deployment. What is only known in a session is checked there.
  const names = (agent.parts ?? []).map((part) => part.name).filter((name) => name.startsWith("functions.")), twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice) throw new Error(`There are two sets of functions called "${twice.slice("functions.".length)}"`);
  return agent;
}

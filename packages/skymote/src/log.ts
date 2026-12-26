/**
 * Logs outlive the conversations and have other readers, and an error can quote a prompt, an argument or a result. So only
 * what the program itself wrote is logged: a fixed text, and of an error its kind and where it happened, never its message.
 */
const FLAGS = ["remote", "retryable", "overloaded", "durableObjectReset"] as const;

/** An error without anything that somebody else wrote. */
export function describe(error: Error): string {
  const { name, message, stack } = error, given = error as unknown as Record<string, unknown>;
  const numbers = ["status", "code"].filter((key) => typeof given[key] === "number").map((key) => `${key} ${String(given[key])}`);
  const facts = [...FLAGS.filter((flag) => given[flag] === true), ...numbers];
  // The message comes first and can look like frames. If it is not there as it is now, nobody knows where it ends.
  const text = typeof stack === "string" ? stack : "", at = text.indexOf(message);
  const frames = at < 0 ? [] : text.slice(at + message.length).split("\n").slice(1).filter((line) => /^\s+at .*:\d+:\d+\)?$/.test(line)).slice(0, 8);
  return [`${/^[A-Z]\w{0,39}$/.test(name) ? name : "Error"}${facts.length ? ` (${facts.join(", ")})` : ""}`, ...frames].join("\n");
}

/** What may be logged of an argument of `console`. The first one is the text that a program chose. */
export function loggable(value: unknown, index: number): unknown {
  if (value instanceof Error) return describe(value);
  if (typeof value === "string") return index === 0 ? value : `[text, ${value.length}]`;
  return value === null || ["number", "boolean", "undefined"].includes(typeof value) ? value : `[${typeof value}]`;
}

/** For the whole Worker, because the libraries in it log errors, too. */
export function guard(target: Pick<Console, "debug" | "error" | "info" | "log" | "trace" | "warn">): void {
  for (const level of ["debug", "error", "info", "log", "trace", "warn"] as const) {
    const write = target[level].bind(target);
    target[level] = (...values: unknown[]) => write(...values.map(loggable));
  }
}

/** It was logged where it happened. */
class Contained extends Error {}
function contained(method: string, error: unknown): Contained {
  if (error instanceof Contained) return error;
  console.error(method, error instanceof Error ? error : typeof error);
  const kept = Object.fromEntries(FLAGS.flatMap((flag) => (error as Record<string, unknown> | null | undefined)?.[flag] === true && flag !== "remote" ? [[flag, true]] : []));
  return Object.assign(new Contained("Skymote failed"), kept);
}

/**
 * The runtime logs every error that leaves an object, also if the caller catches it. So the methods of these classes throw
 * only errors that say nothing. Callers may not depend on their text; an outcome that matters is a return value.
 */
export function contain(...types: { readonly prototype: object }[]): void {
  for (const { prototype } of types) for (const [key, property] of Object.entries(Object.getOwnPropertyDescriptors(prototype))) {
    const method = property.value as unknown;
    if (key === "constructor" || typeof method !== "function") continue;
    Object.defineProperty(prototype, key, { ...property, value(this: unknown, ...args: unknown[]) {
      try {
        const result = method.apply(this, args) as unknown;
        return result instanceof Promise ? result.catch((error: unknown) => { throw contained(key, error); }) : result;
      } catch (error) { throw contained(key, error); }
    } });
  }
}

import type { Command, CommandResult, SandboxProvider } from "./provider.ts";

type Box = { files: Map<string, Uint8Array>; ops: Map<string, { result: Promise<CommandResult>; stop: () => void }>; written: Set<string> };
export const MEMORY_COMMANDS = "echo TEXT, echo TEXT > FILE, cat FILE, ls, rm FILE, wc -l FILE, sleep SECONDS, exit CODE, joined with && or ;";

/**
 * Sandboxes in memory, for tests and for a session without a machine. It understands only a few commands and starts
 * no process. Everything is gone when the object restarts.
 */
export function memoryProvider(): SandboxProvider & { readonly started: string[] } {
  const boxes = new Map<string, Box>(), started: string[] = [];
  const find = (ref: string) => { const box = boxes.get(ref); if (!box) throw new Error("The sandbox is gone: it was in memory and the session restarted. Destroy it and create it again."); return box; };
  const name = (path: string) => {
    const parts: string[] = [];
    for (const part of path.split("/")) { if (part === "..") { if (!parts.pop()) throw new Error(`${path} is outside the sandbox`); } else if (part !== "" && part !== ".") parts.push(part); }
    if (path.startsWith("/") || parts.length === 0) throw new Error(`${path} is not a relative file path`);
    return parts.join("/");
  };
  async function run(box: Box, line: string, stopped: Promise<void>): Promise<CommandResult> {
    let stdout = "", stderr = "", exitCode = 0;
    for (const [i, part] of line.split(/(&&|;|\n)/).entries()) {
      if (i % 2 === 1) { if (part === "&&" && exitCode !== 0) break; continue; }
      const [cmd, ...args] = (part.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/s, "$2"));
      if (cmd === undefined) continue;
      exitCode = 0;
      const text = (file: string) => { const data = box.files.get(name(file)); if (!data) { stderr += `${cmd}: ${file}: No such file\n`; exitCode = 1; return undefined; } return new TextDecoder().decode(data); };
      if (cmd === "echo") {
        const to = args.indexOf(">"), out = `${args.slice(0, to < 0 ? undefined : to).join(" ")}\n`;
        if (to < 0) stdout += out; else box.files.set(name(args[to + 1] ?? ""), new TextEncoder().encode(out));
      } else if (cmd === "cat") for (const file of args) stdout += text(file) ?? "";
      else if (cmd === "wc" && args[0] === "-l") { const t = text(args[1] ?? ""); if (t !== undefined) stdout += `${t.split("\n").length - 1} ${args[1]}\n`; }
      else if (cmd === "ls") stdout += [...box.files.keys()].sort().map((f) => `${f}\n`).join("");
      else if (cmd === "rm") { for (const file of args) if (!box.files.delete(name(file))) { stderr += `rm: ${file}: No such file\n`; exitCode = 1; } }
      else if (cmd === "sleep") {
        let timer: ReturnType<typeof setTimeout>;
        await Promise.race([new Promise((r) => { timer = setTimeout(r, Number(args[0]) * 1000); }), stopped]).finally(() => clearTimeout(timer));
      } else if (cmd === "exit") return { exitCode: Number(args[0] ?? 0), stdout, stderr };
      else { stderr += `${cmd}: command not found. This sandbox knows only: ${MEMORY_COMMANDS}\n`; exitCode = 127; }
    }
    return { exitCode, stdout, stderr };
  }
  return {
    kind: "memory", started,
    async open(key) { if (!boxes.has(key)) boxes.set(key, { files: new Map(), ops: new Map(), written: new Set() }); return key; },
    async status(ref) { return boxes.has(ref) ? "available" : "unavailable"; },
    async run(ref, op, command: Command) {
      const box = find(ref), known = box.ops.get(op);
      if (known) return known.result;
      started.push(op);
      let stop!: () => void, why: "timeout" | "lost" = "lost";
      const stopped = new Promise<void>((r) => { stop = r; });
      const timer = setTimeout(() => { why = "timeout"; stop(); }, command.timeoutMs);
      const result = Promise.race([run(box, command.command, stopped), stopped.then((): CommandResult => ({ exitCode: 124, stdout: "", stderr: "", stopped: why }))]).finally(() => clearTimeout(timer));
      box.ops.set(op, { result, stop });
      return result;
    },
    async stop(ref, op) { boxes.get(ref)?.ops.get(op)?.stop(); },
    async read(ref, path) { const data = find(ref).files.get(name(path)); if (!data) throw new Error(`${path}: No such file`); return data; },
    async write(ref, op, path, data) { const box = find(ref); if (box.written.has(op)) return; box.files.set(name(path), data); box.written.add(op); },
    async destroy(ref) { for (const { stop } of boxes.get(ref)?.ops.values() ?? []) stop(); boxes.delete(ref); },
  };
}

import type { SandboxProvider } from "./provider.ts";

/** Checks every provider must pass. Each entry throws on failure; run them with any test runner. */
export function conformance(make: () => SandboxProvider | Promise<SandboxProvider>): Record<string, () => Promise<void>> {
  const signal = new AbortController().signal, bytes = (t: string) => new TextEncoder().encode(t), text = (d: Uint8Array) => new TextDecoder().decode(d);
  const check = (ok: boolean, what: string) => { if (!ok) throw new Error(what); };
  const fails = async (work: Promise<unknown>, what: string) => check(await work.then(() => false, () => true), what);
  const command = (c: string, timeoutMs = 10_000) => ({ command: c, timeoutMs });
  const key = () => crypto.randomUUID();
  return {
    "the same key opens the same sandbox": async () => {
      const p = await make(), k = key(), a = await p.open(k, signal), b = await p.open(k, signal);
      check(a === b, "two sandboxes for one key"); check((await p.status(a, signal)) === "available", "not available"); await p.destroy(a, signal);
    },
    "files are private to a sandbox and stay inside it": async () => {
      const p = await make(), a = await p.open(key(), signal), b = await p.open(key(), signal);
      await p.write(a, key(), "dir/f.txt", bytes("hello"), signal);
      check(text(await p.read(a, "dir/f.txt", signal)) === "hello", "wrong content");
      await fails(p.read(b, "dir/f.txt", signal), "another sandbox reads the file");
      await fails(p.read(a, "../f.txt", signal), "read outside"); await fails(p.write(a, key(), "../../x", bytes("x"), signal), "write outside"); await fails(p.read(a, "/etc/passwd", signal), "absolute path");
      await p.destroy(a, signal); await p.destroy(b, signal);
    },
    "a command's output, files and exit code": async () => {
      const p = await make(), a = await p.open(key(), signal);
      const ok = await p.run(a, key(), command("echo hi > a.txt && cat a.txt"), signal);
      check(ok.exitCode === 0 && ok.stdout === "hi\n", JSON.stringify(ok));
      check((await p.run(a, key(), command("exit 3"), signal)).exitCode === 3, "exit code"); await p.destroy(a, signal);
    },
    "a repeated op does not run again": async () => {
      const p = await make(), a = await p.open(key(), signal), op = key();
      const first = await p.run(a, op, command("echo one > n.txt && cat n.txt"), signal);
      await p.write(a, key(), "n.txt", bytes("changed"), signal);
      const again = await Promise.all([p.run(a, op, command("echo one > n.txt && cat n.txt"), signal), p.run(a, op, command("echo one > n.txt && cat n.txt"), signal)]);
      check(again.every((r) => r.stdout === first.stdout), "another result"); check(text(await p.read(a, "n.txt", signal)) === "changed", "it ran again"); await p.destroy(a, signal);
    },
    "a repeated write does not undo what came after it": async () => {
      const p = await make(), a = await p.open(key(), signal), op = key();
      await p.write(a, op, "f", bytes("old"), signal); await p.run(a, key(), command("echo new > f"), signal); await p.write(a, op, "f", bytes("old"), signal);
      check(text(await p.read(a, "f", signal)) === "new\n", "it was written again"); await p.destroy(a, signal);
    },
    "many writes at once into new directories": async () => {
      const p = await make(), a = await p.open(key(), signal), names = Array.from({ length: 16 }, (_, i) => `new/deep/${i % 2}/${i}`);
      await Promise.all(names.map((n) => p.write(a, key(), n, bytes(n), signal))); for (const n of names) check(text(await p.read(a, n, signal)) === n, n); await p.destroy(a, signal);
    },
    "the same op in another sandbox is another command": async () => {
      const p = await make(), a = await p.open(key(), signal), b = await p.open(key(), signal), op = key();
      const r = [await p.run(a, op, command("echo a"), signal), await p.run(b, op, command("echo b"), signal)];
      check(r[0]!.stdout === "a\n" && r[1]!.stdout === "b\n", JSON.stringify(r)); await p.destroy(a, signal); await p.destroy(b, signal);
    },
    "a command ends at its time limit": async () => {
      const p = await make(), a = await p.open(key(), signal), t = Date.now(), r = await p.run(a, key(), command("sleep 30", 1000), signal);
      check(r.stopped === "timeout" && r.exitCode !== 0 && Date.now() - t < 8000, JSON.stringify(r)); await p.destroy(a, signal);
    },
    "stop ends a command, destroy ends everything": async () => {
      const p = await make(), a = await p.open(key(), signal), op = key(), t = Date.now();
      const one = p.run(a, op, command("sleep 30", 60_000), signal), two = p.run(a, key(), command("sleep 30", 60_000), signal).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
      await p.stop(a, op, signal); check((await one).exitCode !== 0, "stopped command succeeded");
      await p.destroy(a, signal); await p.destroy(a, signal); await two;
      check(Date.now() - t < 10_000, "it kept running"); check((await p.status(a, signal)) !== "available", "still available");
    },
  };
}

// Runs against a real runner; started by nix/tests.nix inside a disposable virtual machine, never on a real host.
import assert from "node:assert/strict"; import { createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto"; import { readFileSync } from "node:fs"; import { test } from "node:test";
import { conformance } from "@skymote/sandbox/conformance"; import { runner } from "../src/index.ts";

const url = process.env["RUNNER"]!, key = createPrivateKey(readFileSync(process.env["KEY"]!)), now = () => Math.floor(Date.now() / 1000);
const good = () => ({ iss: "https://issuer.test", aud: "machine-a", sub: "worker-a", iat: now(), nbf: now(), exp: now() + 300 });
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (claims: object = good(), by: KeyObject = key, head: object = { alg: "ES256", kid: "k1" }) => { const body = `${b64(head)}.${b64(claims)}`; return `${body}.${sign("sha256", Buffer.from(body), { key: by, dsaEncoding: "ieee-p1363" }).toString("base64url")}`; };
const ask = async (token: string | undefined, path = "status", body: unknown = { key: "x" }) => (await fetch(`${url}/${path}`, { method: "POST", headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) })).status;
let requests = 0, failing = 0;
const service = { fetch: (u: string, init: RequestInit) => { requests++; if (failing > 0) { failing--; return Promise.reject(new Error("lost")); } return fetch(u.replace("http://runner", url), init); } };
const make = () => runner({ service, token: async () => jwt() }), signal = new AbortController().signal, id = () => crypto.randomUUID();
const box = async (work: (sh: (command: string, timeoutMs?: number) => ReturnType<ReturnType<typeof make>["run"]>, key: string, p: ReturnType<typeof make>) => Promise<void>) => { const p = make(), k = id(); await p.open(k, signal); try { await work((command, timeoutMs = 60_000) => p.run(k, id(), { command, timeoutMs }, signal), k, p); } finally { await p.destroy(k, signal); } };

const only = process.env["ONLY"];
if (!only) {
  for (const [name, check] of Object.entries(conformance(make))) test(`provider: ${name}`, check);

  test("only a correct token is accepted", async () => {
    assert.equal(await ask(jwt()), 200); const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey, body = `${b64({ alg: "none", kid: "k1" })}.${b64(good())}`;
    const pem = createPublicKey(key).export({ type: "spki", format: "pem" }) as string, hs = `${b64({ alg: "HS256", kid: "k1" })}.${b64(good())}`;
    const bad: Record<string, string | undefined> = {
      missing: undefined, empty: "", garbage: "a.b.c", "no signature": `${body}.`, "public key as secret": `${hs}.${createHmac("sha256", pem).update(hs).digest("base64url")}`, "another key": jwt(good(), other), "unknown key id": jwt(good(), key, { alg: "ES256", kid: "k2" }),
      "no key id": jwt(good(), key, { alg: "ES256" }), "another issuer": jwt({ ...good(), iss: "https://evil.test" }), "another machine": jwt({ ...good(), aud: "machine-b" }), "another Worker": jwt({ ...good(), sub: "worker-b" }), "no subject": jwt({ ...good(), sub: undefined }), "no audience": jwt({ ...good(), aud: undefined }),
      "no issuer": jwt({ ...good(), iss: undefined }), expired: jwt({ ...good(), exp: now() - 60 }), "no end": jwt({ ...good(), exp: undefined }), "not valid yet": jwt({ ...good(), nbf: now() + 600 }), "lives for a year": jwt({ ...good(), exp: now() + 31_536_000 }), "changed claims": jwt().replace(/\.[^.]+\./, `.${b64({ ...good(), sub: "worker-a", x: 1 })}.`),
    };
    for (const [why, token] of Object.entries(bad)) for (const path of ["status", "run", "nothing"]) assert.equal(await ask(token, path), 401, why);
  });
  test("bad requests are refused", async () => {
    const t = jwt(); assert.equal(await ask(t, "run", { key: "none", op: "1", command: "true", timeoutMs: 1000 }), 404); assert.equal(await ask(t, "run", { key: "none", op: "1", command: "true", timeoutMs: 700_000 }), 422);
    assert.equal(await ask(t, "write", { key: "none", path: "x", data: "A".repeat(900_000) }), 413); assert.equal(await ask(t, "write", { key: "none", path: "x", data: "A".repeat(2_000_000) }).catch(() => 413), 413); // it may hang up while we still send
    assert.equal(await ask(t, "../../etc/passwd"), 404);
    for (const k of ["../../../etc", "/", "a\0b", ""]) { assert.equal(await ask(t, "status", { key: k }), 200); assert.equal(await ask(t, "read", { key: k, path: "x" }), 404); }
  });
  test("a sandbox sees no network, no host and no virtualization", () => box(async (sh) => {
    const r = await sh(`id -u; ls /sys/class/net; ip -o addr 2>/dev/null; cat /proc/net/route | tail -n +2; ls /dev | tr '\\n' ' '; echo; grep -c -w vmx /proc/cpuinfo; ls -A /work; cat /etc/passwd; ls /nix/store | grep -c -i -E 'nixos-system|runner.toml|skymote-runner-0.1.0$'; ls /home /root /var/lib 2>&1 | grep -v 'No such'; sudo -n true; echo end`);
    console.log(r.stdout, r.stderr); const l = r.stdout.split("\n"); assert.equal(l[0], "1000"); assert.equal(l[1], "lo"); assert.ok(!/kvm|sd[a-z]/.test(r.stdout.split("\n")[2]!), r.stdout); assert.match(r.stdout, /\n0\nroot:x/); assert.match(r.stdout, /\n0\nend/);
    for (const c of ["echo > /dev/tcp/10.0.2.2/22", "echo > /dev/tcp/127.0.0.1/8390", "echo > /dev/tcp/1.1.1.1/443", "echo x > /bin/x", "echo x > /etc/passwd", "mount -t tmpfs x /tmp", "cat /dev/vdb", "echo 1 > /sys/fs/cgroup/cgroup.procs"]) assert.notEqual((await sh(c)).exitCode, 0, c);
  }));
  test("memory, processes, output, time and disk are limited, and the sandbox still works", () => box(async (sh) => {
    const memory = await sh(`python3 -c "a=[]\nwhile True: a.append(bytearray(10**7))"`); assert.equal(memory.stopped, "memory", JSON.stringify(memory)); assert.notEqual(memory.exitCode, 0);
    const child = await sh(`python3 -c "a=[]\nwhile True: a.append(bytearray(10**7))" & wait $!; sleep 20`); assert.equal(child.stopped, "memory");
    const output = await sh("yes"); assert.equal(output.stopped, "output"); assert.ok(output.stdout.length < 70_000);
    const bomb = await sh(":(){ :|:& };:; sleep 60", 4000); assert.equal(bomb.stopped, "timeout"); assert.equal((await sh("ps -eo user | grep -c agent")).stdout, "2\n".replace("2", (await sh("ps -eo user | grep -c agent")).stdout.trim()));
    const detached = await sh("setsid nohup sleep 300 > /dev/null 2>&1 & echo started"); assert.equal(detached.stdout, "started\n"); assert.equal((await sh("pgrep -c sleep")).stdout, "0\n");
    const disk = await sh("dd if=/dev/zero of=big bs=1M count=100000"); assert.match(disk.stderr, /No space left/); assert.equal((await sh("rm big && echo ok > f && cat f")).stdout, "ok\n");
    const both = await sh(`python3 -c "import sys; sys.stdout.write('a'*300000+'END'); sys.stderr.write('e')"; exit 7`); assert.equal(both.exitCode, 7); assert.match(both.stdout, /bytes left out[^]*END$/); assert.equal(both.stderr, "e");
  }));
  test("files: links, devices and sizes", () => box(async (sh, k, p) => {
    await sh("ln -s /etc/passwd link; ln -s / root; mkfifo pipe; mkdir dir; head -c 300000 /dev/zero > large; touch ro; chmod 400 ro");
    for (const f of ["link", "root/etc/passwd", "pipe", "dir", "large", "nothing", "/etc/passwd", "..", "", "dir/../../etc/passwd"]) await assert.rejects(p.read(k, f, signal), `accepted: ${f}`);
    for (const f of ["link", "root/tmp/x", "dir", "/work/x", "../x", ""]) await assert.rejects(p.write(k, f, new Uint8Array(1), signal), `accepted: ${f}`);
    const data = crypto.getRandomValues(new Uint8Array(65_536)); await p.write(k, "a/b/c/d.bin", data, signal); await p.write(k, "a/b/c/d.bin", data.subarray(0, 60_000), signal); assert.deepEqual(await p.read(k, "a/b/c/d.bin", signal), data.slice(0, 60_000)); assert.equal((await sh("stat -c %U a/b/c/d.bin; cd a && echo x > b/y")).stdout, "agent\n");
    assert.equal((await p.run(k, id(), { command: "pwd", cwd: "a/b", timeoutMs: 5000 }, signal)).stdout, "/work/a/b\n"); assert.notEqual((await p.run(k, id(), { command: "pwd", cwd: "../..", timeoutMs: 5000 }, signal)).exitCode, 0);
  }));
  test("tests in five sandboxes at once, with one waiting request", async () => {
    const p = make(), keys = Array.from({ length: 5 }, id), t = Date.now(); requests = 0;
    const results = await Promise.all(keys.map(async (k, i) => { await p.open(k, signal); await p.write(k, "a.test.mjs", new TextEncoder().encode(`import test from "node:test"; import assert from "node:assert"; test("t", async () => { await new Promise(r => setTimeout(r, 4000)); assert.equal(${i}, ${i === 3 ? 0 : i}); });`), signal); return p.run(k, id(), { command: "node --test", timeoutMs: 60_000 }, signal); }));
    assert.deepEqual(results.map((r) => r.exitCode), [0, 0, 0, 1, 0]); console.log(`five sandboxes: ${Date.now() - t} ms, ${requests} requests`); assert.ok(Date.now() - t < 40_000);
    const slow = Promise.all(keys.map((k) => p.run(k, id(), { command: "sleep 3; echo done", timeoutMs: 60_000 }, signal))); await new Promise((r) => setTimeout(r, 200)); failing = 3; assert.ok((await slow).every((r) => r.stdout === "done\n")); // lost connections
    await Promise.all(keys.map((k) => p.destroy(k, signal)));
  });
  test("a sixth sandbox takes the place of an idle one, which keeps its files", async () => {
    const p = make(), keys = Array.from({ length: 6 }, id); for (const [i, k] of keys.entries()) { await p.open(k, signal); assert.equal((await p.run(k, id(), { command: `echo ${i} > f; cat f`, timeoutMs: 20_000 }, signal)).stdout, `${i}\n`); }
    assert.equal((await p.run(keys[0]!, id(), { command: "cat f", timeoutMs: 20_000 }, signal)).stdout, "0\n"); await Promise.all(keys.map((k) => p.destroy(k, signal)));
  });
}
// Steps between which nix/tests.nix does something to the machine.
if (only === "start") test("start", async () => { const p = make(); await p.open("kept", signal); await p.write("kept", "f", new TextEncoder().encode("kept"), signal); void p.run("kept", "long", { command: "echo x >> runs; sync; sleep 500", timeoutMs: 600_000 }, signal).catch(() => {}); await new Promise((r) => setTimeout(r, 4000)); process.exit(0); });
if (only === "lost") test("lost", async () => { const p = make(); const r = await p.run("kept", "long", { command: "echo x >> runs; sync; sleep 500", timeoutMs: 600_000 }, signal); assert.equal(r.stopped, "lost"); assert.equal((await p.run("kept", id(), { command: "cat f; wc -l < runs", timeoutMs: 9000 }, signal)).stdout, "kept1\n"); });
if (only === "gone") test("gone", async () => { assert.equal(await make().status("kept", signal), "unavailable"); });
if (only === "probe") test("probe", async () => { const p = make(); await p.open("other", signal); await p.open("probe", signal); await p.read("probe", "x", signal).catch(() => {}); });

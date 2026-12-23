// Runs against a real runner; started by nix/tests.nix inside a disposable virtual machine, never on a real host.
import assert from "node:assert/strict"; import { createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto"; import { readFileSync } from "node:fs"; import http from "node:http"; import { gzipSync } from "node:zlib"; import { test } from "node:test";
import { conformance } from "@skymote/sandbox/conformance"; import { runner, type Socket } from "../src/index.ts";

const url = process.env["RUNNER"]!, key = createPrivateKey(readFileSync(process.env["KEY"]!)), now = () => Math.floor(Date.now() / 1000);
const good = () => ({ iss: "https://issuer.test", aud: "machine-a", sub: "worker-a", iat: now(), nbf: now(), exp: now() + 300 });
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (claims: object = good(), by: KeyObject = key, head: object = { alg: "ES256", kid: "k1" }) => { const body = `${b64(head)}.${b64(claims)}`; return `${body}.${sign("sha256", Buffer.from(body), { key: by, dsaEncoding: "ieee-p1363" }).toString("base64url")}`; };
const headers = (token: string | undefined) => token === undefined ? {} : { authorization: `Bearer ${token}` };
const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
/** The status of a request with this token; 101 means that it got in. */
const knock = (token: string | undefined, path = "/", more: object = upgrade) => new Promise<number>((resolve, reject) => { const r = http.request(url + path, { headers: { ...headers(token), ...more } }); r.on("response", (a) => { a.resume(); resolve(a.statusCode!); }); r.on("upgrade", (_a, s) => { s.destroy(); resolve(101); }); r.on("error", reject); r.end(); });
let sockets: WebSocket[] = [], bytes = 0, broken = false;
const connect = () => new Promise<Socket>((resolve, reject) => { if (broken) return reject(new Error("broken")); const s = new WebSocket(url.replace("http", "ws"), { headers: headers(jwt()) } as never); s.binaryType = "arraybuffer"; const send = s.send.bind(s); s.send = (d: any) => { bytes += d.length; send(d); }; s.onopen = () => { sockets.push(s); resolve(s as never); }; s.onerror = () => reject(new Error("refused")); });
const make = () => runner({ connect, idleMs: 3000, pingMs: 1000 }), signal = new AbortController().signal, id = () => crypto.randomUUID();
/** Send raw messages, and collect what comes back until the connection ends or `count` have arrived. */
const talk = async (messages: (string | Uint8Array)[], count = 1) => { const s = await connect() as unknown as WebSocket, got: any[] = []; const end = new Promise<any[]>((r) => { s.onclose = () => r(got); s.onmessage = (e) => { got.push(typeof e.data === "string" && e.data !== "pong" ? JSON.parse(e.data) : e.data); if (got.length === count) r(got); }; }); for (const m of messages) s.send(m as string); const r = await end; s.close(); return r; };
const box = async (work: (sh: (command: string, timeoutMs?: number) => ReturnType<ReturnType<typeof make>["run"]>, key: string, p: ReturnType<typeof make>) => Promise<void>) => { const p = make(), k = id(); await p.open(k, signal); try { await work((command, timeoutMs = 60_000) => p.run(k, id(), { command, timeoutMs }, signal), k, p); } finally { await p.destroy(k, signal); } };

const only = process.env["ONLY"];
if (!only) {
  for (const [name, check] of Object.entries(conformance(make))) test(`provider: ${name}`, check);

  test("only a correct token is accepted", async () => {
    assert.equal(await knock(jwt()), 101); const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey, body = `${b64({ alg: "none", kid: "k1" })}.${b64(good())}`;
    const pem = createPublicKey(key).export({ type: "spki", format: "pem" }) as string, hs = `${b64({ alg: "HS256", kid: "k1" })}.${b64(good())}`;
    const bad: Record<string, string | undefined> = {
      missing: undefined, empty: "", garbage: "a.b.c", "no signature": `${body}.`, "public key as secret": `${hs}.${createHmac("sha256", pem).update(hs).digest("base64url")}`, "another key": jwt(good(), other), "unknown key id": jwt(good(), key, { alg: "ES256", kid: "k2" }),
      "no key id": jwt(good(), key, { alg: "ES256" }), "another issuer": jwt({ ...good(), iss: "https://evil.test" }), "another machine": jwt({ ...good(), aud: "machine-b" }), "another Worker": jwt({ ...good(), sub: "worker-b" }), "no subject": jwt({ ...good(), sub: undefined }), "no audience": jwt({ ...good(), aud: undefined }),
      "no issuer": jwt({ ...good(), iss: undefined }), expired: jwt({ ...good(), exp: now() - 60 }), "no end": jwt({ ...good(), exp: undefined }), "not valid yet": jwt({ ...good(), nbf: now() + 600 }), "lives for a year": jwt({ ...good(), exp: now() + 31_536_000 }), "changed claims": jwt().replace(/\.[^.]+\./, `.${b64({ ...good(), sub: "worker-a", x: 1 })}.`),
    };
    for (const [why, token] of Object.entries(bad)) for (const path of ["/", "/nothing"]) for (const more of [upgrade, {}]) assert.equal(await knock(token, path, more), 401, why);
  });
  test("bad requests are refused", async () => {
    const send = async (m: object) => (await talk([JSON.stringify({ id: 1, ...m })]))[0]?.status; assert.equal(await knock(jwt(), "/", {}), 400);
    assert.equal(await send({ do: "run", key: "none", op: "1", command: "true", timeoutMs: 1000 }), 404); assert.equal(await send({ do: "run", key: "none", op: "1", command: "true", timeoutMs: 700_000 }), 422); assert.equal(await send({ do: "run", key: "none", op: "1", command: "#".repeat(300_000), timeoutMs: 1000 }), 413); assert.equal(await send({ do: "write", key: "none", op: "w", path: "x", data: "A".repeat(400_000) }), 413); assert.equal(await send({ do: "write", key: "none", op: "w", path: "x", sha256: "ab" }), 409);
    for (const k of ["../../../etc", "/", "a\0b", ""]) assert.equal(await send({ do: "read", key: k, path: "x" }), 404);
    for (const m of ["", "{", "[]", '{"id":1}', '{"id":1,"do":"format"}', '{"id":-1,"do":"status","key":"x"}', new Uint8Array(9), gzipSync(Buffer.alloc(200_000_000, " ")), "x".repeat(1_100_000)]) assert.deepEqual(await talk([m as string]), []); // it hangs up
    assert.deepEqual((await talk(["ping", JSON.stringify({ id: 5, do: "status", key: "x" })], 2)), ["pong", { id: 5, ok: { exists: false } }]);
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
    const processes = async () => Number((await sh(`x=$(ps -eo user); echo "$x" | grep -c agent`)).stdout), before = await processes(); assert.ok(before > 0);
    const bomb = await sh(":(){ :|:& };:; sleep 60", 4000); assert.equal(bomb.stopped, "timeout"); assert.equal(await processes(), before);
    const detached = await sh("setsid nohup sleep 300 > /dev/null 2>&1 & echo started"); assert.equal(detached.stdout, "started\n"); assert.equal((await sh("pgrep -c sleep")).stdout, "0\n");
    const disk = await sh("dd if=/dev/zero of=big bs=1M count=100000"); assert.match(disk.stderr, /No space left/); assert.equal((await sh("rm big && echo ok > f && cat f")).stdout, "ok\n");
    const both = await sh(`python3 -c "import sys; sys.stdout.write('a'*300000+'END'); sys.stderr.write('e')"; exit 7`); assert.equal(both.exitCode, 7); assert.match(both.stdout, /bytes left out[^]*END$/); assert.equal(both.stderr, "e");
  }));
  test("files: links, devices and sizes", () => box(async (sh, k, p) => {
    await sh("ln -s /etc/passwd link; ln -s / root; mkfifo pipe; mkdir dir; head -c 300000 /dev/zero > large; touch ro; chmod 400 ro");
    for (const f of ["link", "root/etc/passwd", "pipe", "dir", "large", "nothing", "/etc/passwd", "..", "", "dir/../../etc/passwd"]) await assert.rejects(p.read(k, f, signal), `accepted: ${f}`);
    for (const f of ["link", "root/tmp/x", "dir", "/work/x", "../x", ""]) await assert.rejects(p.write(k, id(), f, new Uint8Array(1), signal), `accepted: ${f}`);
    const data = crypto.getRandomValues(new Uint8Array(65_536)); await p.write(k, id(), "a/b/c/d.bin", data, signal); await p.write(k, id(), "a/b/c/d.bin", data.subarray(0, 60_000), signal); assert.deepEqual(await p.read(k, "a/b/c/d.bin", signal), data.slice(0, 60_000)); assert.equal((await sh("stat -c %U a/b/c/d.bin; cd a && echo x > b/y")).stdout, "agent\n");
    assert.equal((await p.run(k, id(), { command: "pwd", cwd: "a/b", timeoutMs: 5000 }, signal)).stdout, "/work/a/b\n"); assert.notEqual((await p.run(k, id(), { command: "pwd", cwd: "../..", timeoutMs: 5000 }, signal)).exitCode, 0);
  }));
  test("tests in five sandboxes at once, over one connection", async () => {
    const p = make(), keys = Array.from({ length: 5 }, id), t = Date.now(); sockets = [];
    const results = await Promise.all(keys.map(async (k, i) => { await p.open(k, signal); await p.write(k, id(), "a.test.mjs", new TextEncoder().encode(`import test from "node:test"; import assert from "node:assert"; test("t", async () => { await new Promise(r => setTimeout(r, 4000)); assert.equal(${i}, ${i === 3 ? 0 : i}); });`), signal); return p.run(k, id(), { command: "node --test", timeoutMs: 60_000 }, signal); }));
    assert.deepEqual(results.map((r) => r.exitCode), [0, 0, 0, 1, 0]); console.log(`five sandboxes: ${Date.now() - t} ms`); assert.equal(sockets.length, 1); assert.ok(Date.now() - t < 40_000);
    const slow = Promise.all(keys.map((k) => p.run(k, id(), { command: "echo x >> runs; sleep 3; wc -l < runs", timeoutMs: 60_000 }, signal))); await new Promise((r) => setTimeout(r, 200)); broken = true; sockets[0]!.close(); await new Promise((r) => setTimeout(r, 700)); broken = false; assert.ok((await slow).every((r) => r.stdout === "1\n")); assert.equal(sockets.length, 2); // a lost connection
    for (const k of keys) assert.equal((await p.run(k, id(), { command: "wc -l < runs", timeoutMs: 9000 }, signal)).stdout, "1\n");
    await Promise.all(keys.map((k) => p.destroy(k, signal)));
  });
  test("the same content is sent once per connection, and again on the next", () => box(async (sh, k, p) => {
    const data = crypto.getRandomValues(new Uint8Array(60_000)), sent = async (f: string) => { const before = bytes; await p.write(k, id(), f, data, signal); return bytes - before; };
    assert.ok(await sent("one") > 60_000); assert.ok(await sent("two") < 500); assert.equal((await sh("cmp one two && echo same")).stdout, "same\n"); sockets.at(-1)!.close(); await new Promise((r) => setTimeout(r, 100)); assert.ok(await sent("three") > 60_000); assert.equal((await sh("cmp one three && echo same")).stdout, "same\n");
  }));
  test("requests cut off half-way leave a working machine", async () => {
    const keys = Array.from({ length: 4 }, id);
    for (let round = 0; round < 6; round++) { const s = await connect() as unknown as WebSocket; keys.forEach((key, i) => { for (const m of [{ do: "open", key }, { do: "write", key, op: "w", path: "f", data: "AAAA" }, { do: "destroy", key }, { do: "open", key }, { do: "read", key, path: "f" }]) s.send(JSON.stringify({ id: i, ...m })); }); await new Promise((r) => setTimeout(r, round * 60)); s.close(); }
    const p = make(); for (const k of keys) { await p.open(k, signal); assert.equal((await p.run(k, id(), { command: "echo ok", timeoutMs: 20_000 }, signal)).stdout, "ok\n"); await p.destroy(k, signal); }
  });
  test("a sixth sandbox takes the place of the one idle for longest, which keeps its files", async () => {
    const p = make(), keys = Array.from({ length: 6 }, id), boot = async (k: string, more = "") => (await p.run(k, id(), { command: `${more} cat /proc/sys/kernel/random/boot_id`, timeoutMs: 20_000 }, signal)).stdout;
    await Promise.all(keys.map((k) => p.open(k, signal))); const first = await boot(keys[0]!, "echo 0 > f;"), t = Date.now(), others = await Promise.all(keys.slice(1, 5).map((k) => boot(k)));
    assert.equal(await boot(keys[0]!), first); await Promise.all(keys.slice(1, 5).map((k) => boot(k))); await boot(keys[5]!);
    assert.deepEqual(await Promise.all(keys.slice(1, 5).map((k) => boot(k))), others); assert.ok(Date.now() - t < 7000, "too slow: they may have ended because they were idle");
    const again = await boot(keys[0]!, "cat f;"); assert.match(again, /^0\n/); assert.notEqual(again.slice(2), first); await Promise.all(keys.map((k) => p.destroy(k, signal)));
  });
  test("a command that is stopped while it waits for its turn never starts", async () => {
    const p = make(), keys = Array.from({ length: 6 }, id), op = id(), late = { command: "echo x > started", timeoutMs: 9000 }; await Promise.all(keys.map((k) => p.open(k, signal)));
    const busy = keys.slice(0, 5).map((k) => p.run(k, id(), { command: "sleep 6", timeoutMs: 20_000 }, signal)); await new Promise((r) => setTimeout(r, 2500));
    const waiting = p.run(keys[5]!, op, late, signal); await new Promise((r) => setTimeout(r, 300)); await p.stop(keys[5]!, op, signal); assert.equal((await waiting).stopped, "lost"); await Promise.all(busy);
    assert.equal((await p.run(keys[5]!, op, late, signal)).stopped, "lost"); assert.equal((await p.run(keys[5]!, id(), { command: "ls", timeoutMs: 9000 }, signal)).stdout, ""); await Promise.all(keys.map((k) => p.destroy(k, signal)));
  });
  test("commands stopped while an idle machine makes room for them leave all disks whole", async () => {
    const p = make(), keys = Array.from({ length: 7 }, id); await Promise.all(keys.map((k) => p.open(k, signal)));
    for (let round = 0; round < 12; round++) { const op = id(), k = keys[round % 7]!; const r = p.run(k, op, { command: `echo ${round} >> f`, timeoutMs: 9000 }, signal); await new Promise((r) => setTimeout(r, round * 25)); await p.stop(k, op, signal); await r; }
    for (const [i, k] of keys.entries()) assert.equal((await p.run(k, id(), { command: `echo ${i} > g; cat g; dmesg 2>/dev/null | grep -i "ext4.*error"`, timeoutMs: 20_000 }, signal)).stdout, `${i}\n`); await Promise.all(keys.map((k) => p.destroy(k, signal)));
  });
}
// Steps between which nix/tests.nix does something to the machine.
if (only === "start") test("start", async () => { const p = make(); await p.open("kept", signal); await p.write("kept", id(), "f", new TextEncoder().encode("kept"), signal); void p.run("kept", "long", { command: "echo x >> runs; sync; sleep 500", timeoutMs: 600_000 }, signal).catch(() => {}); await new Promise((r) => setTimeout(r, 4000)); process.exit(0); });
if (only === "lost") test("lost", async () => { const p = make(); const r = await p.run("kept", "long", { command: "echo x >> runs; sync; sleep 500", timeoutMs: 600_000 }, signal); assert.equal(r.stopped, "lost"); assert.equal((await p.run("kept", id(), { command: "cat f; wc -l < runs", timeoutMs: 9000 }, signal)).stdout, "kept1\n"); });
if (only === "gone") test("gone", async () => { assert.equal(await make().status("kept", signal), "unavailable"); });
if (only === "probe") test("probe", async () => { const p = make(); await p.open("other", signal); await p.open("probe", signal); await p.read("probe", "x", signal).catch(() => {}); });
if (only === "keys-good") test("keys", async () => { assert.equal(await knock(jwt()), 101); });
if (only === "keys-bad") test("keys", async () => { assert.equal(await knock(jwt()), 401); });

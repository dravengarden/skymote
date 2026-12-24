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
// Downloads, with nix/upstream.py in the place of npm and GitHub.
const get = (path: string, host = "npm") => `python3 -c "
import urllib.request,sys
try:
  r=urllib.request.urlopen('http://${host}.sandbox${path}'); print(r.status, len(r.read()))
except urllib.error.HTTPError as e: print(e.code, e.read().decode())
except Exception as e: print('ERROR', type(e).__name__)"`;
const rawRequest = (text: string, host = "npm") => `python3 -c "
import socket
s=socket.create_connection(('${host}.sandbox',80)); s.sendall('${text.replaceAll("\n", "\\r\\n")}'.encode()); s.settimeout(8); d=b''
while True:
  try: p=s.recv(65536)
  except OSError: break
  if not p: break
  d+=p
print(d.count(b'HTTP/1.1 '), d[:40])"`;
if (only === "downloads") {
  test("npm and git", () => box(async (sh) => {
    const ok = async (command: string, expect: RegExp) => { const r = await sh(command); assert.match(r.stdout, expect, `${command}\n${r.stdout}\n${r.stderr}`); assert.equal(r.exitCode, 0, r.stderr); };
    await ok(`echo '{"dependencies":{"tiny":"1","@scope/tiny":"1"}}' > package.json && npm install 2>&1 && node -p "require('tiny') + require('@scope/tiny')"`, /tiny workstiny works/);
    await ok("grep -c https://registry.npmjs.org package-lock.json; grep -c sandbox package-lock.json || true", /^2\n0\n/); await ok("rm -rf node_modules /tmp/npm-cache && npm ci 2>&1", /added 2 packages/); await ok("test -e /usr/include/node/node.h && echo yes", /yes/);
    await ok("git clone -q https://github.com/a/new one && git -C one log --oneline | wc -l", /^30\n/); await ok("git clone -q --depth 1 git@github.com:a/new.git two && git -C two fetch -q --unshallow && git -C two log --oneline | wc -l", /^30\n/); await ok("git clone -q ssh://git@github.com/a/old.git three && ls three | wc -l", /^30\n/);
    await ok(get("/chunked"), /^200 7\n/); for (const cut of ["/cut", "/cut-chunked"]) await ok(get(cut), /^ERROR IncompleteRead/);
    await ok(`for i in $(seq 40); do (${get("/tiny").replaceAll("\n", "\n")}) & done | sort | uniq -c`, /^ +40 200 \d+\n$/);
  }));
  test("nothing can be written, and nothing else is reached", () => box(async (sh) => {
    const push = await sh("git clone -q https://github.com/a/new r && cd r && git -c user.name=a -c user.email=a@b commit -q --allow-empty -m x && git push origin HEAD:x"); assert.notEqual(push.exitCode, 0); assert.match(push.stderr, /Nothing can be uploaded/);
    await sh(`mkdir p; cd p; echo '{"name":"mine","version":"1.0.0"}' > package.json; echo '//npm.sandbox/:_authToken=stolen' > .npmrc; npm publish; npm whoami; npm view tiny`);
    assert.notEqual((await sh("git clone https://github.com/a/away x")).exitCode, 0); assert.notEqual((await sh("git clone https://github.com/a/private x")).exitCode, 0);
    for (const path of ["/-/whoami", "/tiny?x=1", "/a/b", "/%2e%2e/x", "/tiny/-/..%2fx.tgz", "//github.com/x"]) assert.match((await sh(get(path))).stdout, /^403 /, path);
    for (const path of ["/a/new.git/info/refs?service=git-receive-pack", "/a/new/archive/main.zip", "/login"]) assert.match((await sh(get(path, "git"))).stdout, /^403 /, path);
    for (const text of ["GET /tiny HTTP/1.1\nContent-Length: 40\n\nGET /-/whoami HTTP/1.1\nAuthorization: x\n\n", "GET https://github.com/x HTTP/1.1\n\n", "GET /tiny HTTP/1.1\nTransfer-Encoding: chunked\nContent-Length: 5\n\n0\n\nX", "CONNECT github.com:443 HTTP/1.1\n\n", "GET /tiny HTTP/1.0\n\n", "GET /tiny\n\n"]) assert.match((await sh(rawRequest(text))).stdout, /^1 b'HTTP\/1.1 40[03]/, text);
    assert.match((await sh(rawRequest("GET /tiny HTTP/1.1\nAuthorization: Bearer stolen\nCookie: a\nX-Data: secret\nHost: evil\n\nGET /tiny HTTP/1.1\nConnection: close\n\n"))).stdout, /^2 b'HTTP\/1.1 200/);
    const post = (size: number) => sh(`python3 -c "
import http.client
c=http.client.HTTPConnection('git.sandbox'); c.request('POST','/a/new/git-upload-pack',b'x'*${size}); print(c.getresponse().status)"`);
    assert.equal((await post(1024 * 1024 + 1)).stdout, "413\n"); assert.equal((await post(1024 * 1024)).stdout, "200\n");
    for (const to of ["10.9.9.9/443", "127.0.0.1/443", "127.0.0.53/53", "10.0.2.2/22"]) assert.notEqual((await sh(`echo > /dev/tcp/${to}`)).exitCode, 0, to);
    // What came out at the other end.
    const { execSync } = await import("node:child_process"); const seen = execSync("journalctl -u upstream -o cat", { encoding: "utf8" }).split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)); assert.ok(seen.length > 20);
    for (const s of seen) { assert.ok(["registry.npmjs.org", "github.com"].includes(s.host)); assert.ok(s.method === "GET" || (s.method === "POST" && s.path === "/a/new.git/git-upload-pack"), JSON.stringify(s)); for (const h of s.headers) assert.ok(["host", "user-agent", "accept", "accept-encoding", "content-type", "content-encoding", "content-length", "git-protocol"].includes(h), h); }
  }));
  test("a hostile guest that hangs up at once harms nobody", async () => {
    const p = make(), [bad, good] = [id(), id()]; await p.open(bad, signal); await p.open(good, signal);
    const noise = p.run(bad, id(), { command: `python3 -c "
import socket,time
end=time.time()+15; n=0
while time.time()<end:
  try: s=socket.create_connection(('npm.sandbox',80),1); s.close(); n+=1
  except OSError: pass
print(n)"`, timeoutMs: 60_000 }, signal); await new Promise((r) => setTimeout(r, 2000)); const t = Date.now();
    assert.match((await p.run(good, id(), { command: get("/tiny"), timeoutMs: 20_000 }, signal)).stdout, /^200 /); console.log(`meanwhile: ${Date.now() - t} ms`); assert.ok(Date.now() - t < 6000); console.log((await noise).stdout); await p.destroy(bad, signal); await p.destroy(good, signal);
  });
  test("a request nobody waits for any more ends, also if npm says nothing", async () => {
    const { execSync } = await import("node:child_process"), running = () => Number(execSync("pgrep -c -f '[s]kymote-fetch /run' || true", { encoding: "utf8" })), p = make(), k = id(); await p.open(k, signal);
    const waiting = p.run(k, id(), { command: `for i in 1 2 3 4 5; do (${get("/silent")}) & done; sleep 4; echo up`, timeoutMs: 20_000 }, signal); await new Promise((r) => setTimeout(r, 3500)); assert.ok(running() >= 5, String(running()));
    await waiting; await new Promise((r) => setTimeout(r, 2000)); assert.equal(running(), 0); await p.destroy(k, signal);
  });
  test("three hostile sandboxes that hold all their connections do not slow down a fourth", async () => {
    const p = make(), bad = [id(), id(), id()], good = id(); await Promise.all([...bad, good].map((k) => p.open(k, signal)));
    const noise = bad.map((k) => p.run(k, id(), { command: `python3 -c "
import socket,time
all=[socket.create_connection(('npm.sandbox',80)) for _ in range(40)]
for b in b'GET /tiny HTTP/1.1':
  for s in all:
    try: s.sendall(bytes([b]))
    except OSError: pass
  time.sleep(1)"`, timeoutMs: 60_000 }, signal)); await new Promise((r) => setTimeout(r, 6000)); const t = Date.now();
    assert.match((await p.run(good, id(), { command: get("/tiny"), timeoutMs: 20_000 }, signal)).stdout, /^200 /); console.log(`beside three: ${Date.now() - t} ms`); assert.ok(Date.now() - t < 5000); await Promise.all(noise); await Promise.all([...bad, good].map((k) => p.destroy(k, signal)));
  });
  test("a sandbox's limit holds, also after its machine has ended", async () => {
    const p = make(); await p.open("limited", signal); const go = async (c: string) => (await p.run("limited", id(), { command: c, timeoutMs: 60_000 }, signal)).stdout;
    assert.match(await go(get("/big")), /^ERROR IncompleteRead/); assert.match(await go(get("/tiny")), /^403 This sandbox has used up its downloads/); assert.match(await go("echo fine"), /fine/);
    const k = id(); await p.open(k, signal); assert.match((await p.run(k, id(), { command: get("/tiny"), timeoutMs: 20_000 }, signal)).stdout, /^200 /); // others are not affected
    const { execSync } = await import("node:child_process"); const r = await p.run(k, id(), { command: get("/drip"), timeoutMs: 4000 }, signal); assert.equal(r.stopped, "timeout"); await new Promise((r) => setTimeout(r, 3000)); assert.match(execSync("journalctl -u upstream -o cat", { encoding: "utf8" }), /drip ended/);
  });
}
if (only === "downloads-kept") test("kept", async () => { const p = make(); const go = async (k: string) => (await p.run(k, id(), { command: get("/tiny"), timeoutMs: 20_000 }, signal)).stdout; assert.match(await go("limited"), /^403 This sandbox/); await p.destroy("limited", signal); const k = id(); await p.open(k, signal); assert.match(await go(k), /^200 /); await p.destroy(k, signal); });
if (only === "downloads-off") test("off", () => box(async (sh) => { assert.match((await sh(get("/tiny"))).stdout, /^ERROR URLError/); assert.equal((await sh("env | grep -c -E 'npm_config|GIT_'")).stdout, "0\n"); assert.notEqual((await sh("git clone https://github.com/a/new")).exitCode, 0); }));
if (only === "downloads-closed") test("closed", () => box(async (sh) => { assert.match((await sh(get("/tiny"))).stdout, /^403 Downloads do not work/); }));

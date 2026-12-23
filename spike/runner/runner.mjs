// Spike runner: loopback HTTP, OIDC check, bubblewrap in a systemd unit per command.
import http from "node:http"; import net from "node:net"; import dns from "node:dns/promises";
import { createHash, createPublicKey, verify } from "node:crypto";
import { spawn } from "node:child_process";
import { gzipSync } from "node:zlib"; import fs from "node:fs"; import path from "node:path";
const { ISS, AUD, SUB, ROOT, SANDBOX_PATH, CA, FORWARD, PORT = "0" } = process.env;
const ALLOW = new Set(["registry.npmjs.org"]);
for (const d of ["box", "ops", "run"]) fs.mkdirSync(path.join(ROOT, d), { recursive: true, mode: 0o700 });
const log = (o) => fs.appendFileSync(path.join(ROOT, "log.jsonl"), JSON.stringify({ at: Date.now(), ...o }) + "\n");
const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 24);

let jwks = { at: 0, keys: [] };
async function auth(h) {
  const [a, b, c] = (h ?? "").replace(/^Bearer /, "").split("."); if (!c) throw new Error("no token");
  const head = JSON.parse(Buffer.from(a, "base64url")), p = JSON.parse(Buffer.from(b, "base64url"));
  if (head.alg !== "ES256") throw new Error("alg");
  if (!jwks.keys.some((k) => k.kid === head.kid) && Date.now() - jwks.at > 10_000) jwks = { at: Date.now(), keys: (await (await fetch(`${ISS}/.well-known/jwks.json`, { signal: AbortSignal.timeout(8000) })).json()).keys };
  const k = jwks.keys.find((k) => k.kid === head.kid); if (!k) throw new Error("kid");
  if (!verify("sha256", Buffer.from(`${a}.${b}`), { key: createPublicKey({ key: k, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(c, "base64url"))) throw new Error("signature");
  const now = Date.now() / 1000;
  if (p.iss !== ISS) throw new Error("iss"); if (![p.aud].flat().includes(AUD)) throw new Error("aud");
  if (p.sub !== SUB) throw new Error("sub"); if (!(p.exp > now - 5) || (p.nbf ?? 0) > now + 30) throw new Error("time");
  return p;
}

// Proxy on a unix socket: only named hosts, only 443, never a private address.
const priv = (ip) => net.isIPv6(ip) || /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|22[4-9]|2[3-5]\d)\./.test(ip);
const sock = path.join(ROOT, "run", "proxy.sock"); fs.rmSync(sock, { force: true });
const proxy = http.createServer((q, s) => { s.writeHead(403).end(); });
proxy.on("connect", async (q, c) => {
  const [host, port] = q.url.split(":"); const no = (why) => { log({ proxy: "deny", url: q.url, why }); c.end("HTTP/1.1 403 Forbidden\r\n\r\n"); };
  c.on("error", () => {});
  if (!ALLOW.has(host) || port !== "443") return no("host");
  let ip; try { ip = (await dns.lookup(host, { family: 4 })).address; } catch { return no("dns"); }
  if (priv(ip)) return no("private " + ip);
  const u = net.connect(443, ip, () => { c.write("HTTP/1.1 200 OK\r\n\r\n"); u.pipe(c); c.pipe(u); }); u.on("error", () => c.destroy()); c.on("close", () => u.destroy());
});
proxy.listen(sock);

const etc = path.join(ROOT, "etc"); fs.mkdirSync(etc, { recursive: true });
fs.writeFileSync(path.join(etc, "hosts"), "127.0.0.1 localhost\n::1 localhost\n"); fs.writeFileSync(path.join(etc, "passwd"), "agent:x:1000:100:agent:/work:/bin/sh\n"); fs.writeFileSync(path.join(etc, "group"), "users:x:100:\n"); fs.writeFileSync(path.join(etc, "nsswitch.conf"), "hosts: files dns\npasswd: files\ngroup: files\n");
const boxDir = (b) => path.join(ROOT, "box", hash(b)), CAP = 1024 * 1024;
const cut = (t) => t.length <= 65536 ? t : `${t.slice(0, 32768)}\n[${t.length - 65536} characters cut: write long output to a file and read the part you need]\n${t.slice(-32768)}`;
const live = new Map(); // op -> {child, unit, asked, waiters}
const doneFile = (op) => path.join(ROOT, "ops", hash(op) + ".done"), startFile = (op) => path.join(ROOT, "ops", hash(op) + ".start");
function start({ op, box, command, timeoutMs, network }) {
  const dir = boxDir(box); if (!fs.existsSync(dir)) throw new Error("no such sandbox; create it first");
  if (!(timeoutMs <= 600_000)) throw new Error("timeout above 10 minutes");
  try { fs.writeFileSync(startFile(op), JSON.stringify({ op, box, command, at: Date.now() }), { flag: "wx" }); } catch (e) { if (e.code === "EEXIST") { log({ dup: op }); return { started: false }; } throw e; }
  const unit = `skymote-spike-op-${hash(op)}`;
  const inner = network ? `node /forward.mjs & sleep 0.3; export NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128 npm_config_proxy=http://127.0.0.1:3128 npm_config_https_proxy=http://127.0.0.1:3128; bash -c "$1"` : `exec bash -c "$1"`;
  const args = ["--user", "--collect", "--pipe", "--wait", `--unit=${unit}`, "--slice=skymotespike-box.slice",
    "-p", "MemoryMax=2G", "-p", "MemorySwapMax=0", "-p", "CPUQuota=200%", "-p", "TasksMax=256", "-p", `RuntimeMaxSec=${Math.ceil(timeoutMs / 1000)}`, "-p", "KillMode=control-group", "-p", "TimeoutStopSec=3", "-p", "OOMPolicy=kill",
    "bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--cap-drop", "ALL", "--ro-bind", "/nix/store", "/nix/store", "--proc", "/proc", "--dev", "/dev", "--size", "268435456", "--tmpfs", "/tmp",
    "--ro-bind", etc, "/etc", "--dir", "/bin", "--symlink", SANDBOX_PATH.split(":")[0] + "/sh", "/bin/sh", "--dir", "/usr/bin", "--symlink", process.env.ENV_BIN, "/usr/bin/env",
    "--bind", dir, "/work", "--chdir", "/work", "--setenv", "HOME", "/work", "--setenv", "PATH", SANDBOX_PATH, "--setenv", "LANG", "C.UTF-8", "--setenv", "SSL_CERT_FILE", CA, "--setenv", "NODE_EXTRA_CA_CERTS", CA,
    ...(network ? ["--ro-bind", sock, "/proxy.sock", "--ro-bind", FORWARD, "/forward.mjs"] : []),
    "--", "bash", "-c", inner, "sh", command];
  const child = spawn("systemd-run", args, { stdio: ["ignore", "pipe", "pipe"] });
  const o = { stdout: "", stderr: "" }; let bytes = 0;
  for (const k of ["stdout", "stderr"]) child[k].on("data", (d) => { bytes += d.length; if (bytes <= CAP) o[k] += d; else if (bytes - d.length <= CAP) { o[k] += "\n[output over 1 MiB: command stopped]"; stop(op); } });
  const rec = { child, unit, asked: Date.now(), waiters: new Set() }; live.set(op, rec); log({ start: op, box });
  child.on("close", (code) => {
    const at = JSON.parse(fs.readFileSync(startFile(op))).at;
    const result = /Finished with result: (\S+)/.exec(o.stderr)?.[1];
    const why = bytes > CAP ? "" : result === "oom-kill" ? "[stopped: over the 2 GiB memory limit]" : result === "timeout" ? `[stopped after ${timeoutMs} ms]` : "";
    const err = o.stderr.replace(/^[ ]*(Running as unit|Finished with result|Main processes terminated|Service runtime|CPU time consumed|Memory peak|Memory swap peak|IO bytes|IP traffic).*\n?/gm, "").trim();
    const v = { exitCode: result === "timeout" ? 124 : bytes > CAP || result === "oom-kill" ? 137 : code ?? -1, stdout: cut(o.stdout), stderr: [err, why].filter(Boolean).join("\n") };
    fs.writeFileSync(doneFile(op), JSON.stringify(v)); live.delete(op); log({ end: op, code }); for (const w of rec.waiters) w();
  });
  return { started: true };
}
function stop(op) { const r = live.get(op); if (r) { log({ stop: op }); spawn("systemctl", ["--user", "stop", r.unit + ".service"], { stdio: "ignore" }); } return { ok: true }; }
setInterval(() => { for (const [op, r] of live) if (!r.waiters.size && Date.now() - r.asked > 120_000) { log({ orphan: op }); stop(op); } }, 5000);
async function wait({ ops, ms }, closed) {
  const get = () => Object.fromEntries(ops.flatMap((op) => fs.existsSync(doneFile(op)) ? [[op, JSON.parse(fs.readFileSync(doneFile(op)))]] : live.has(op) ? [] : [[op, { exitCode: -1, stdout: "", stderr: "[lost: the runner restarted]" }]]));
  const now = get(); if (Object.keys(now).length) return now;
  await new Promise((r) => { const recs = ops.map((o) => live.get(o)).filter(Boolean); const end = () => { clearTimeout(t); for (const x of recs) { x.waiters.delete(end); x.asked = Date.now(); } r(); }; const t = setTimeout(end, Math.min(ms, 25_000)); for (const x of recs) x.waiters.add(end); closed(end); });
  return get();
}
function file(box, p) { // no symlink may lead out of the sandbox
  const dir = fs.realpathSync(boxDir(box)), full = path.resolve(dir, p); if (!full.startsWith(dir + "/")) throw new Error("path outside the sandbox");
  let q = full; while (!fs.existsSync(q)) q = path.dirname(q); const real = fs.realpathSync(q); if (real !== dir && !real.startsWith(dir + "/")) throw new Error("path outside the sandbox"); return full;
}
const names = path.join(ROOT, "names.json"); const load = () => fs.existsSync(names) ? JSON.parse(fs.readFileSync(names)) : [];
const api = {
  ping: (b, _c, claims) => ({ ok: true, claims }),
  hold: async ({ ms }) => { await new Promise((r) => setTimeout(r, ms)); return { heldMs: ms }; },
  open: ({ box }) => { fs.mkdirSync(boxDir(box), { recursive: true, mode: 0o700 }); fs.writeFileSync(names, JSON.stringify([...new Set([...load(), box])])); return { ok: true }; },
  list: ({ prefix }) => load().filter((x) => x.startsWith(prefix)),
  destroy: ({ box }) => { fs.rmSync(boxDir(box), { recursive: true, force: true }); fs.writeFileSync(names, JSON.stringify(load().filter((x) => x !== box))); return { ok: true }; },
  run: async (b, closed) => { start(b); return wait({ ops: [b.op], ms: 2000 }, closed); },
  start, stop: ({ op }) => stop(op), wait,
  read: ({ box, path: p }) => { const f = file(box, p); if (fs.statSync(f).size > CAP) throw new Error("file over 1 MiB"); return { text: fs.readFileSync(f, "utf8") }; },
  write: ({ box, path: p, text }) => { const f = file(box, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return { ok: true }; },
};
const srv = http.createServer(async (q, s) => {
  const send = (c, v) => { if (s.writableEnded) return; const z = gzipSync(JSON.stringify(v)); s.writeHead(c, { "content-type": "application/json", "content-encoding": "gzip", "content-length": z.length }).end(z); };
  let claims; try { claims = await auth(q.headers.authorization); } catch (e) { log({ denied: String(e.message ?? e) }); return send(401, { error: "unauthorized" }); }
  try {
    const f = api[q.url.slice(1)]; if (!f) return send(404, { error: "unknown" });
    const parts = []; let n = 0; for await (const d of q) { n += d.length; if (n > 2 * CAP) return send(413, { error: "too large" }); parts.push(d); }
    send(200, await f(JSON.parse(Buffer.concat(parts) || "{}"), (cb) => s.on("close", cb), claims));
  } catch (e) { send(400, { error: String(e.message ?? e) }); }
});
srv.listen(Number(PORT), "127.0.0.1", () => { fs.writeFileSync(path.join(ROOT, "port"), String(srv.address().port)); });

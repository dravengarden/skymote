import { op } from "./lib.mjs"; const m = (p, b) => op("tp", "machine", { path: p, body: b }); await m("open", { box: "tp" });
import { randomBytes } from "node:crypto";
for (const kb of [1, 64, 256, 1000]) { const text = randomBytes(kb * 512).toString("hex"); const t0 = Date.now(); const w = await m("write", { box: "tp", path: "f", text }); const up = Date.now() - t0; const l = [];
 for (let i = 0; i < 5; i++) { const t = Date.now(); const r = await m("read", { box: "tp", path: "f" }); l.push(r.error ? "ERR " + r.error.slice(0, 40) : Date.now() - t); } console.log(kb + " KiB", "write", w.error ?? up, "read", l.join(" ")); }

import { op } from "./lib.mjs"; import { randomBytes } from "node:crypto"; const s = "ln" + Date.now().toString(36);
const m = async (p, b) => { for (let i = 0; i < 8; i++) { const r = await op(s, "machine", { path: p, body: b }); if (!r.error) return r; } throw new Error("setup failed"); };
await m("open", { box: s }); for (const kb of [64, 256, 1000]) await m("write", { box: s, path: "r" + kb, text: randomBytes(Math.min(kb, 1000) * 512).toString("hex") }).catch(() => console.log("write", kb, "failed 8x"));
const sum = (k, a) => { const ok = a.filter((x) => typeof x[1] === "number").map((x) => x[0]).sort((x, y) => x - y); const bad = a.filter((x) => typeof x[1] !== "number"); console.log(k.padEnd(10), `ok ${ok.length}/${a.length} p50 ${ok[ok.length >> 1]} max ${ok.at(-1)}`, [...new Set(bad.map((b) => b[1].slice(0, 40)))].join(",")); };
sum("ping", await op(s, "timed", { path: "list", body: { prefix: "q" }, n: 40 }));
for (const kb of [64, 256, 1000]) sum(kb + "K", await op(s, "timed", { path: "read", body: { box: s, path: "r" + kb }, n: 5 }));
sum("64Kx5", (await op(s, "timed", { path: "read", body: { box: s, path: "r64" }, parallel: 5, n: 2 })).flat());

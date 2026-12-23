import { op } from "./lib.mjs"; const m = (p, b) => op("tp", "machine", { path: p, body: b });
import { randomBytes } from "node:crypto"; const rnd = (kb) => randomBytes(kb * 512).toString("hex");
await m("write", { box: "tp", path: "r", text: rnd(256) }); await m("write", { box: "tp", path: "z", text: "abc def\n".repeat(32768) });
const time = async (f) => { const t = Date.now(); const r = await f(); return (JSON.stringify(r).includes('"error"') ? "ERR " : "") + (Date.now() - t); };
console.log("256K random x1", await time(() => m("read", { box: "tp", path: "r" })));
console.log("256K random x4 parallel", await time(() => Promise.all([1, 2, 3, 4].map(() => m("read", { box: "tp", path: "r" })))));
console.log("256K text x1", await time(() => m("read", { box: "tp", path: "z" })));

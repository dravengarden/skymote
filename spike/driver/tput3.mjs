import { op } from "./lib.mjs"; import { randomBytes } from "node:crypto"; const s = process.argv[2] ?? "tp";
await op(s, "machine", { path: "open", body: { box: s } });
console.log(await op(s, "where")); const rd = (f, o) => op(s, "timed", { path: "read", body: { box: s, path: f }, ...o });
for (const kb of [1, 64, 256]) await op(s, "machine", { path: "write", body: { box: s, path: "r" + kb, text: randomBytes(kb * 512).toString("hex") } });
for (const f of ["r1", "r64", "r256"]) console.log(f, JSON.stringify(await rd(f, { n: 6 })));
console.log("r64 x4", JSON.stringify(await rd("r64", { parallel: 4, n: 2 })));
console.log("ping x40", JSON.stringify((await op(s, "timed", { path: "list", body: { prefix: "q" }, n: 40 }))));

import { op, uid } from "./lib.mjs";
const s = uid("t5"), m = (path, body) => op(s, "machine", { path, body });
const p = await m("ping", {}); if (p.claims) for (const k of ["iss", "sub"]) p.claims[k] = p.claims[k].replace(/[0-9a-f]{32}/, "<id>"); console.log("ping", JSON.stringify(p));
const lat = []; for (let i = 0; i < 20; i++) { const t = Date.now(); const a = await op(s, "ping"); const t1 = Date.now(); await m("list", { prefix: "x" }); lat.push([t1 - t, Date.now() - t1]); }
const med = (i) => lat.map((l) => l[i]).sort((a, b) => a - b)[10]; console.log("client->DO p50", med(0), "client->DO->Hawk p50", med(1));
for (const ms of [25000, 25000, 25000, 60000]) { const t = Date.now(); console.log("hold", ms, JSON.stringify(await m("hold", { ms })), Date.now() - t); }

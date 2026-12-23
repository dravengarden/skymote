import { op, KEY, BASE, finish, script, uid, sleep } from "./lib.mjs"; const s = uid("t8");
const ws = new WebSocket(`${BASE.replace("https", "wss")}/${s}/ws`, { headers: { authorization: `Bearer ${KEY}` } }); await new Promise((r, j) => { ws.onopen = r; ws.onerror = (e) => j(new Error(e.message ?? "ws")); });
const ask = () => new Promise((r) => { ws.onmessage = (e) => r(JSON.parse(e.data).boot); ws.send("x"); });
await finish(s, await script(s, "return (await tools.test_mark({n:1,ms:100})).n"));
let last = await ask(); console.log(new Date().toISOString(), s, "after run", last);
for (const gap of [8, 12, 30, 60, 120, 60]) { await sleep(gap * 1000); const b = await ask(); console.log("idle", gap, "s ->", b === last ? "stayed in memory" : "hibernated"); last = b; }
console.log(new Date().toISOString(), JSON.stringify((await op(s, "stats")).boots.length)); ws.close();

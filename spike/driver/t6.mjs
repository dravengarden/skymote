import { op, script, finish, uid, sleep } from "./lib.mjs";
const s = uid("t6");
const id = await script(s, `await tools.sandbox_create({id:"a"}); const r = await tools.sandbox_exec({id:"a", command:"echo run >> runs; for i in $(seq 30); do echo tick $i; sleep 10; done; wc -l < runs", timeout_ms: 400000}); return r.exitCode + ' ' + r.stdout.slice(-20)`);
const t = Date.now(); await sleep(60_000); await op(s, "restart"); await sleep(90_000); await op(s, "restart");
const r = await finish(s, id); console.log(s, r.text ?? r, Date.now() - t, JSON.stringify((await op(s, "stats")).boots.length));

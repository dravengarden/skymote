import { op, finish, uid } from "./lib.mjs"; const s = uid("one"); const id = crypto.randomUUID();
console.log(await op(s, "submit", { op: id, prompt: process.argv[2] })); const t = Date.now(); const r = await finish(s, id); console.log(r, Date.now() - t);
for (const e of await op(s, "messages")) for (const m of e.model ?? []) console.log("---", m.role, JSON.stringify(m.content).slice(0, 1500)); const st = await op(s, "stats"); console.log(JSON.stringify({ reqs: st.reqs, usage: st.usage, retries: st.retries, scripts: st.scripts }).slice(0, 1500));

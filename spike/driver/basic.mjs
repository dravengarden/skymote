import { op, run, uid } from "./lib.mjs";
const s = uid("basic");
console.log(await op(s, "ping"));
console.log(await run(s, "const r = await tools.test_mark({n:1,ms:50}); return {r, sum: 1+1}"));
console.log(await run(s, "return await api('github')"));
console.log(await op(s, "stats"));

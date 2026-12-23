import { op, run, script, finish, uid, sleep } from "./lib.mjs";
const only = process.argv.slice(2);
const T = {
  async restart() { // 2a: 12 finished sequential calls, then a restart during call 13
    const s = uid("t2a");
    const id = await script(s, "let a=[]; for (let i=1;i<=20;i++) a.push((await tools.test_mark({n:i,ms: i===13?8000:100})).n); return a");
    await sleep(6000); const before = await op(s, "stats"); await op(s, "restart");
    const r = await finish(s, id); const st = await op(s, "stats");
    return { status: r.status, text: r.text, before: before.effects, effects: st.effects, boots: st.boots.length };
  },
  async restart5() { // several restarts while parallel calls run
    const s = uid("t2b");
    const id = await script(s, "return (await Promise.all(Array.from({length:60},(_,i)=>tools.test_mark({n:i,ms:3000})))).length");
    const seen = [];
    for (let i = 0; i < 3; i++) { await sleep(4000); await op(s, "restart"); await sleep(500); seen.push((await op(s, "stats")).effects); }
    const r = await finish(s, id); const st = await op(s, "stats");
    return { status: r.status, text: r.text, seen, effects: st.effects, scripts: st.scripts, boots: st.boots.length };
  },
  async crash() { // 2b: the script object dies
    const s = uid("t2c");
    const id = await script(s, "for (let i=1;i<=5;i++) await tools.test_mark({n:i,ms:100}); await tools.test_mark({n:6,ms:6000}); await tools.test_mark({n:7,ms:100}); return 'finished'");
    await sleep(4000); const t = Date.now(); await op(s, "crash-script");
    const r = await finish(s, id); await sleep(3000); const st = await op(s, "stats");
    return { status: r.status, text: r.text, endedAfterMs: Date.now() - t - 3000, effects: st.effects, scripts: st.scripts, next: (await run(s, "return 'ok'")).text };
  },
  async loop() { // 3: endless loop; the session must stay responsive
    const s = uid("t3a"); await run(s, "return 1");
    const id = await script(s, "while(true){}"); const t = Date.now(); const lat = []; let done;
    const w = finish(s, id).then((r) => (done = r));
    while (!done) { const p = Date.now(); await op(s, "ping"); lat.push(Date.now() - p); await sleep(100); }
    await w; lat.sort((a, b) => a - b);
    return { ms: Date.now() - t, text: done.text, pings: lat.length, p50: lat[lat.length >> 1], max: lat.at(-1), next: (await run(s, "return 'ok'")).text };
  },
  async memory() { const s = uid("t3b"); const r = await run(s, "const a=[]; while(true) a.push('x'.repeat(1e6)+a.length)"); return { ms: r.ms, text: r.text, next: (await run(s, "return 'ok'")).text }; },
  async output() {
    const s = uid("t3c"); const a = await run(s, "return 'ab '.repeat(300000)");
    const b = await run(s, '// @options: {"max_output_tokens": 500000}\nreturn "ab ".repeat(300000)');
    const c = await run(s, '// @options: {"max_output_tokens": 100}\nreturn "ab ".repeat(300000)');
    const d = await run(s, "for(let i=0;i<200000;i++) text('line '+i)");
    return { a: a.text?.length, b: b.text?.length, c: c.text?.length, d: [d.status, d.text?.length, d.ms], tail: b.text?.slice(-200) };
  },
  async timeout() { const s = uid("t3d"); return run(s, '// @options: {"timeout_ms": 3000}\nawait tools.test_mark({n:1,ms:60000}); return 1'); },
  async unattended() { // restart with no client: how long until work resumes?
    const s = uid("t2d");
    const id = await script(s, "for (let i=1;i<=3;i++) await tools.test_mark({n:i,ms:100}); await tools.test_mark({n:4,ms:8000}); await tools.test_mark({n:5,ms:10}); return 'ok'");
    await sleep(3000); const t = Date.now(); await op(s, "restart");
    let st; do { await sleep(1000); st = await op(s, "stats"); } while (st.effects?.d !== 5 && Date.now() - t < 120000);
    return { resumedAfterMs: st.effects.last - t, effects: st.effects, boots: st.boots.length };
  },
  async attended() { // same, but the client reconnects through the harness at once
    const s = uid("t2e");
    const id = await script(s, "for (let i=1;i<=3;i++) await tools.test_mark({n:i,ms:100}); await tools.test_mark({n:4,ms:8000}); await tools.test_mark({n:5,ms:10}); return 'ok'");
    await sleep(3000); const t = Date.now(); await op(s, "restart"); const r = await finish(s, id); const st = await op(s, "stats");
    return { resumedAfterMs: st.effects.last - t, text: r.text, effects: st.effects };
  },
  async baseline() { const s = uid("t3e"); await run(s, "return 1"); const l = []; for (let i = 0; i < 30; i++) { const p = Date.now(); await op(s, "ping"); l.push(Date.now() - p); await sleep(100); } l.sort((a, b) => a - b); return { p50: l[15], max: l.at(-1) }; },
  async quota() { // 4: restart at call 99, then calls 100 and 101
    const s = uid("t4");
    const id = await script(s, `await Promise.all(Array.from({length:98},(_,i)=>tools.test_mark({n:i+1,ms:300})));
      await tools.test_mark({n:99,ms:9000}); await tools.test_mark({n:100,ms:10});
      try { await tools.test_mark({n:101,ms:10}); return '101 allowed' } catch (e) { return 'refused: ' + e.message }`);
    let st; do { await sleep(300); st = await op(s, "stats"); } while (!(st.effects?.d >= 99));
    await op(s, "restart"); const r = await finish(s, id); const e = await op(s, "stats");
    return { text: r.text, status: r.status, effects: e.effects, scripts: e.scripts, boots: e.boots.length, ms: r.ms };
  },
};
for (const [k, f] of Object.entries(T)) if (!only.length || only.includes(k)) { const t = Date.now(); console.log(`== ${k}`, JSON.stringify(await f().catch((e) => String(e)), null, 1).slice(0, 2600), `(${Date.now() - t} ms)`); }

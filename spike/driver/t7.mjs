import { op, sleep } from "./lib.mjs";
const s = "t7", box = "t7.a", m = (p, b) => op(s, "machine", { path: p, body: b }); let n = 0; const tag = Date.now();
async function sh(command, o = {}) { const o_ = `t7.${tag}.${n++}`; const a = await m("start", { op: o_, box, command, timeoutMs: 300000, ...o }); if (a.error) return a; let r; do r = await m("wait", { ops: [o_], ms: 20000 }); while (!r.error && !r[o_]); return r[o_] ?? r; }
const show = (k, r) => console.log(`== ${k}: exit ${r.exitCode}\n${((r.stdout ?? "") + (r.stderr ?? "") + (r.error ?? "")).slice(-500).trim()}`);
await m("destroy", { box }); await m("open", { box });
await m("write", { box, path: "package.json", text: JSON.stringify({ name: "demo", type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "^3" } }) });
await m("write", { box, path: "sum.test.js", text: 'import {test,expect} from "vitest"; test("sum",()=>expect(1+1).toBe(2)); test("bad",()=>expect(1).toBe(1));' });
show("install without network", await sh("timeout 20 npm install --no-audit --no-fund --fetch-retries=0 2>&1 | tail -4"));
show("npm install + npm test", await sh("npm install --no-audit --no-fund 2>&1 | tail -3 && time npm test", { network: true }));
show("other domain", await sh("node -e \"fetch('https://example.com').then(r=>console.log('REACHED',r.status),e=>console.log('blocked',e.cause?.code??e.message))\"; exec 3<>/dev/tcp/127.0.0.1/3128; printf 'CONNECT example.com:443 HTTP/1.1\\r\\n\\r\\n' >&3; timeout 3 head -1 <&3; exec 4<>/dev/tcp/127.0.0.1/3128; printf 'CONNECT 192.168.0.1:443 HTTP/1.1\\r\\n\\r\\n' >&4; timeout 3 head -1 <&4", { network: true }));
show("direct network", await sh("for h in 1.1.1.1/443 192.168.0.1/80 192.168.0.96/22; do timeout 3 bash -c \"exec 3<>/dev/tcp/$h\" 2>&1 | tail -1 && echo end $h; done", { network: true }));
show("isolation", await sh("id; ls / /home /srv /run /etc 2>&1; ls /proc | grep -c '^[0-9]'; env | cut -d= -f1 | paste -sd' '; touch /nix/store/x 2>&1; grep CapEff /proc/self/status"));
show("memory", await sh("node -e \"const a=[];while(1)a.push(Buffer.alloc(5e7,1))\"; echo after"));
show("fork bomb", await sh("for i in $(seq 1000); do sleep 5 & done 2>&1 | tail -1; echo made $(ls /proc | grep -c '^[0-9]')"));
show("output flood", await sh("yes | head -c 50000000").then((r) => r)); 
const t=Date.now(); show("timeout", await sh("sleep 100 & sleep 100", { timeoutMs: 4000 })); console.log("took", Date.now() - t);
show("symlink", await sh("ln -s /nix/store out")); console.log(JSON.stringify(await m("read", { box, path: "out/x" })), JSON.stringify(await m("read", { box, path: "../../port" })));
show("still fine", await sh("echo ok; du -sh . | cut -f1"));

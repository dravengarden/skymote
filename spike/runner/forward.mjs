import net from "node:net"; // inside the sandbox: 127.0.0.1:3128 -> proxy socket
net.createServer((c) => { const u = net.connect("/proxy.sock"); c.pipe(u); u.pipe(c); c.on("error", () => u.destroy()); u.on("error", () => c.destroy()); }).listen(3128, "127.0.0.1");

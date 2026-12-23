import type { SandboxProvider } from "@skymote/sandbox";
import { Connection, type ConnectionOptions, type Socket } from "./connection.ts";
export { type ConnectionOptions, Refused, type Socket } from "./connection.ts";

/** Sandboxes on a machine of ours that runs `skymote-runner`. */
export function runner(options: ConnectionOptions): SandboxProvider {
  const machine = new Connection(options);
  return {
    kind: "runner",
    async open(key, signal) { await machine.call({ do: "open", key }, signal); return key; },
    async status(key, signal) { return (await machine.call({ do: "status", key }, signal)).exists ? "available" : "unavailable"; },
    run: (key, op, command, signal) => machine.call({ do: "run", key, op, ...command }, signal),
    async stop(key, op, signal) { await machine.call({ do: "stop", key, op }, signal); },
    async read(key, path, signal) { return Uint8Array.from(atob((await machine.call({ do: "read", key, path }, signal)).data), (c) => c.charCodeAt(0)); },
    async write(key, op, path, data, signal) { await machine.call({ do: "write", key, op, path }, signal, data); },
    async destroy(key, signal) { await machine.call({ do: "destroy", key }, signal); },
    prepare: () => machine.open(),
    release: () => machine.close(),
  };
}

/** Connect from a Worker through a Workers VPC binding, with the Worker's own identity. */
export const throughVpc = (service: Fetcher, identity: OidcTokenBinding): ConnectionOptions["connect"] => async (signal) => {
  const response = await service.fetch("http://runner/", { headers: { upgrade: "websocket", authorization: `Bearer ${await identity.getToken()}` }, signal });
  const socket = response.webSocket;
  if (!socket) throw new Error(response.status === 401 ? "it refused our identity" : `status ${response.status}`);
  socket.binaryType = "arraybuffer";
  socket.accept();
  return socket as Socket;
};

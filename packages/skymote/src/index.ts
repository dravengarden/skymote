import type { Env } from "./env.ts";
import { handle } from "./worker.ts";
export { Access } from "./access.ts";
export { Connection } from "./acp/connection.ts";
export { Directory } from "./directory.ts";
export { Session } from "./session.ts";
export { Treasury } from "./treasury.ts";

export default {
  async fetch(request, env) {
    try { return await handle(request, env); } catch (error) {
      console.error("request failed", error);
      return Response.json({ error: "Internal error" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

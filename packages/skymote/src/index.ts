import type { Env } from "./env.ts";
import { Access } from "./access.ts";
import { Box, DebianPackages, Downloads } from "./box.ts";
import { Connection } from "./acp/connection.ts";
import { Directory } from "./directory.ts";
import { contain, guard } from "./log.ts";
import { Session } from "./session.ts";
import { Treasury } from "./treasury.ts";
import { handle } from "./worker.ts";
export { Access, Box, Connection, DebianPackages, Directory, Downloads, Session, Treasury };

guard(console);
contain(Access, Box, Connection, Directory, Session, Treasury);

export default {
  async fetch(request, env) {
    try { return await handle(request, env); } catch (error) {
      console.error("request failed", error);
      return Response.json({ error: "Internal error" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

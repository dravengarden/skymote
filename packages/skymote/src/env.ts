import type { CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import type { Access } from "./access.ts";
import type { Connection } from "./acp/connection.ts";
import type { Budget, Price } from "./budget.ts";
import type { Directory } from "./directory.ts";
import type { Host } from "./host.ts";
import type { Session } from "./session.ts";
import type { Treasury } from "./treasury.ts";

export interface Env {
  readonly SESSION: DurableObjectNamespace<Session>;
  readonly DIRECTORY: DurableObjectNamespace<Directory>;
  /** One object per open ACP connection, named `<user>/<random>`. */
  readonly CONNECTION: DurableObjectNamespace<Connection>;
  /** One object, named `access`. */
  readonly ACCESS: DurableObjectNamespace<Access>;
  /** One object, named `treasury`. */
  readonly TREASURY: DurableObjectNamespace<Treasury>;
  /** `CodemodeSandbox` of the script Worker. */
  readonly SCRIPT: { getByName(name: string): CodemodeRemote };
  readonly AI: Ai;
  readonly SKILLS: R2Bucket;
  /** The runner on our machine through Workers VPC, and the identity it accepts. Without them files are only in memory. */
  readonly HAWK?: Fetcher;
  readonly HAWK_TOKEN?: OidcTokenBinding;
  readonly MODEL: string;
  /** What `MODEL` costs, and how much may be spent. See `budget.ts`; without valid values nothing is sent to the model. */
  readonly PRICE: Price;
  readonly BUDGETS: Budget[];
  readonly OWNER: string;
  /** The release that `skymote apply` deployed. Its skills are in the bucket below `releases/<release>/skills/`. */
  readonly RELEASE?: string;
  /** Who else may let users in, see `host.ts`. */
  readonly HOST_TOOLS?: import("./connections/definitions.ts").HostTools;
  readonly HOSTS?: Host[];
  /** `off`: scripts get no functions for sandboxes. */
  readonly SANDBOXES?: string;
  /** A session ends so many days after its last use. */
  readonly KEEP_DAYS?: number;
  /** How long the token of a machine lasts. */
  readonly TOKEN_DAYS?: number;
  /** Secret, from the time before every machine had its own token. Whoever has it is the owner. */
  readonly OWNER_TOKEN?: string;
}

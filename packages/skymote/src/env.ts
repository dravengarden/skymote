import type { CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import type { Directory } from "./directory.ts";
import type { Session } from "./session.ts";

export interface Env {
  readonly SESSION: DurableObjectNamespace<Session>;
  readonly DIRECTORY: DurableObjectNamespace<Directory>;
  /** `CodemodeSandbox` of the script Worker. */
  readonly SCRIPT: { getByName(name: string): CodemodeRemote };
  readonly AI: Ai;
  readonly SKILLS: R2Bucket;
  /** The runner on our machine through Workers VPC, and the identity it accepts. Without them files are only in memory. */
  readonly HAWK?: Fetcher;
  readonly HAWK_TOKEN?: { getToken(): Promise<{ readonly token: string }> };
  readonly MODEL: string;
  readonly OWNER: string;
  /** Secret. Whoever has it is the owner. */
  readonly OWNER_TOKEN: string;
}

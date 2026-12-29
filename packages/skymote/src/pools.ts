import type { Pool } from "@skymote/sandbox";
import { MEMORY_COMMANDS, memoryProvider } from "@skymote/sandbox/memory";
import { containers } from "@skymote/sandbox-container";
import { runner, throughVpc } from "@skymote/sandbox-runner";
import type { Env } from "./env.ts";
import { bindingsOf, SIZES } from "./pool-setting.ts";

const TOOLS = "Has bash, git, node 24, python 3, gcc, make, jq, rg.";
const NETWORK = "No network, except that npm installs public packages and git clones public GitHub repositories (read-only, no pip, no curl, no push). Never put secrets into it.";
const ENDS = "Only the disk is kept between commands: background processes end with their command.";

export function poolsOf(env: Env): Record<string, Pool> {
  const settings = env.SANDBOXES;
  if (settings === undefined || settings === "off") return { memory: { provider: memoryProvider(), max: 5, about: `Files in memory, for trying things out. It is not a real computer and knows only: ${MEMORY_COMMANDS}` } };
  return Object.fromEntries(settings.map((s): [string, Pool] => {
    if ("runner" in s) {
      const { service, token } = bindingsOf(s.name), all = env as unknown as Record<string, unknown>;
      return [s.name, { provider: runner({ connect: throughVpc(all[service] as Fetcher, all[token] as OidcTokenBinding) }), max: s.max ?? 5, about: s.about ?? `Linux, 2 CPUs, 4 GB disk. ${TOOLS} ${NETWORK} ${ENDS}` }];
    }
    const [cpu, memory, disk] = SIZES[s.container];
    return [s.name, { provider: containers((key) => env.BOX.getByName(`box/${key}`), { pool: s.name, size: s.container, downloads: s.downloads }), max: s.max ?? 3,
      about: s.about ?? `Linux in the cloud, ${cpu} CPU, ${memory} GiB memory, ${disk} GB disk. ${TOOLS} ${s.downloads ? NETWORK : "No network at all."} ${ENDS} Commands start in /work, and paths are relative to it.` }];
  }));
}

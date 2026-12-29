import { withDeadline } from "@skymote/sandbox";
import type { Shelf } from "./keeper.ts";

const PACKAGES = "ca-certificates git python3 gcc g++ libc6-dev make jq ripgrep unzip xz-utils procps";
const IMAGE = "cloudflare/debian-trixie";
/** Another recipe makes another base. */
const RECIPE = `set -e; export DEBIAN_FRONTEND=noninteractive
apt-get update -q; apt-get install -y -q --no-install-recommends -o Dpkg::Options::=--force-unsafe-io ${PACKAGES}
apt-get clean; rm -rf /var/lib/apt/lists/*; mkdir -p /work; git config --system init.defaultBranch main
git config --system --add url.https://github.com/.insteadOf git@github.com:
git config --system --add url.https://github.com/.insteadOf ssh://git@github.com/; sync`;
const DAY_MS = 86_400_000, BUILD_MS = 5 * 60_000, FRESH_MS = 14 * DAY_MS, RETRY_MS = DAY_MS, SETTLED_MS = 3_600_000;

type Base = { readonly id: string; readonly recipe: string; readonly at: number };
export type Workshop = Pick<Container, "running" | "start" | "destroy" | "exec" | "snapshotContainer" | "setInactivityTimeout">;
interface Options { readonly machine: Workshop; readonly storage: Shelf; /** Lets it reach Debian. */ connect(): Promise<void>; readonly now?: () => number }

/**
 * Cloudflare's own image has Node, but no git, Python or compiler. They are installed once in a container of their own, whose snapshot
 * every sandbox begins with. So nobody needs Docker or a registry. No command of a model ever runs in this container.
 */
export class Toolbox {
  readonly #o: Options; readonly #now: () => number; #building: Promise<string> | undefined;
  constructor(options: Options) { this.#o = options; this.#now = options.now ?? Date.now; }

  /** The snapshot. The first time it takes about half a minute. */
  async tools(): Promise<string> {
    const { kv } = this.#o.storage, base = kv.get<Base>("base");
    if (base?.recipe !== RECIPE) return this.#build();
    // Later, with the corrections that Debian has made since. Until then the old one is good enough.
    if (this.#now() - base.at > FRESH_MS && this.#now() - (kv.get<number>("tried") ?? 0) > RETRY_MS) { kv.put("tried", this.#now()); kv.put("renew", true); await this.#o.storage.setAlarm(this.#now()); }
    return base.id;
  }
  /** To renew the base, or because a build has taken too long. If this object does not know of it, it was restarted meanwhile. */
  async alarm() {
    const { machine, storage: { kv } } = this.#o;
    if (this.#building) return;
    if (kv.get("building")) { if (machine.running) await machine.destroy(); kv.delete("building"); }
    if (kv.get("renew")) { kv.delete("renew"); await this.#build(); }
  }
  /** It did not start. A new one starts for sure, so the fault is elsewhere; an old one may be deleted. */
  failed(id: string) {
    const { kv } = this.#o.storage, base = kv.get<Base>("base");
    if (base?.id === id && this.#now() - base.at > SETTLED_MS) kv.delete("base");
  }

  #build(): Promise<string> { return (this.#building ??= this.#make().finally(() => { this.#building = undefined; })); }
  async #make() {
    const { machine, storage, connect } = this.#o;
    if (machine.running) await machine.destroy(); // of a build that was cut off
    storage.kv.put("building", true); await storage.setAlarm(this.#now() + 2 * BUILD_MS);
    await connect();
    machine.start({ image: IMAGE, instance: "standard-2", enableInternet: false, entrypoint: ["sleep", "infinity"] });
    try {
      await machine.setInactivityTimeout(BUILD_MS);
      return await withDeadline(BUILD_MS, undefined, "The base for sandboxes", async () => {
        const { exitCode } = await (await machine.exec(["bash", "-c", RECIPE], { stdout: "ignore", stderr: "ignore" })).output();
        if (exitCode !== 0) throw new Error(`The base for sandboxes could not be made: exit code ${exitCode}`);
        const { id } = await machine.snapshotContainer({ name: "skymote-base" });
        storage.kv.put("base", { id, recipe: RECIPE, at: this.#now() } satisfies Base);
        return id;
      });
    } finally { await machine.destroy(); storage.kv.delete("building"); }
  }
}

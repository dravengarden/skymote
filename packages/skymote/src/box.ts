import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import AGENT from "@skymote/sandbox-container/agent";
import { DEBIAN, debian, download, GITHUB, Keeper, NPM, type Remote, type Said, type Shape, Told, Toolbox } from "@skymote/sandbox-container";
import type { Command } from "@skymote/sandbox";
import type { Env } from "./env.ts";
import type { PoolSetting } from "./pool-setting.ts";

/** What a sandbox reaches instead of the network. The settings of today decide, also for a sandbox that was made before. */
export class Downloads extends WorkerEntrypoint<Env, { pool: string }> {
  override async fetch(request: Request) {
    const { SANDBOXES } = this.env, allowed = Array.isArray(SANDBOXES) && (SANDBOXES as readonly PoolSetting[]).some((s) => s.name === this.ctx.props.pool && "container" in s && s.downloads);
    return allowed ? download(request) : new Response("Skymote: downloads are not allowed any more\n", { status: 403 });
  }
}
export class DebianPackages extends WorkerEntrypoint<Env> { override fetch(request: Request) { return debian(request); } }

/** Everything else that goes wrong is thrown, and the caller tries again. */
async function said<T>(work: () => T | Promise<T>): Promise<Said<T>> {
  try { return { value: await work() }; } catch (error) { if (error instanceof Told) return { problem: error.message }; throw error; }
}
const BASE = "base";

/** One container: of a sandbox, `box/<key>`, or the one where their tools are installed, `base`. */
export class Box extends DurableObject<Env> implements Remote {
  readonly #machine = this.ctx.container!;
  readonly #exports = (this.ctx as unknown as { exports: Record<"Downloads" | "DebianPackages", (options: object) => Fetcher> }).exports;
  readonly #toolbox = this.ctx.id.name !== BASE ? undefined : new Toolbox({ machine: this.#machine, storage: this.ctx.storage,
    connect: () => this.#machine.interceptOutboundHttp(DEBIAN, this.#exports.DebianPackages({})) });
  readonly #keeper = new Keeper({ machine: this.#machine, storage: this.ctx.storage, agent: AGENT,
    base: () => this.env.BOX.getByName(BASE).tools(), baseFailed: (id) => this.env.BOX.getByName(BASE).toolsFailed(id),
    connect: async ({ pool, downloads }) => { if (downloads) for (const host of [NPM, GITHUB]) await this.#machine.interceptOutboundHttps(host, this.#exports.Downloads({ props: { pool } })); } });

  tools() { return this.#toolbox!.tools(); }
  async toolsFailed(id: string) { this.#toolbox!.failed(id); }

  /** The tools are waited for here, because a command has less time. */
  open(shape: Shape) { return said(async () => { await this.#keeper.open(shape); await this.env.BOX.getByName(BASE).tools(); }); }
  status() { return said(() => this.#keeper.status()); }
  run(op: string, command: Command, ms: number) { return said(() => this.#keeper.run(op, command, ms)); }
  stop(op: string) { return said(() => this.#keeper.stop(op)); }
  read(path: string) { return said(() => this.#keeper.read(path)); }
  write(op: string, path: string, data: Uint8Array) { return said(() => this.#keeper.write(op, path, data)); }
  destroy() { return said(() => this.#keeper.destroy()); }
  override alarm() { return this.#toolbox ? this.#toolbox.alarm() : this.#keeper.alarm(); }
}

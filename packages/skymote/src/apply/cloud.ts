import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { canonical, sha256 } from "./directory.ts";

/** A configuration for Wrangler. */
export type WorkerConfig = { readonly name: string; readonly [key: string]: unknown };
/** The version of a Worker that answers now. */
export interface Live {
  readonly id: string;
  readonly bindings: readonly ({ readonly name: string; readonly type: string } & Record<string, unknown>)[];
  readonly runtime: Readonly<Record<string, unknown>>;
}
/** What `apply` needs from Cloudflare. "Not there" is an answer; everything else that goes wrong throws. */
export interface Cloud {
  live(worker: string): Promise<Live | undefined>;
  secrets(worker: string): Promise<string[]>;
  hasBucket(bucket: string): Promise<boolean>;
  createBucket(bucket: string): Promise<void>;
  get(bucket: string, key: string): Promise<string | undefined>;
  put(bucket: string, key: string, file: string): Promise<void>;
  /** The digest of what would be uploaded. */
  build(config: WorkerConfig): Promise<string>;
  deploy(config: WorkerConfig, message: string, secretsFile?: string): Promise<void>;
}

class Failed extends Error {
  readonly output: string;
  constructor(what: string, output: string) { super(`Wrangler failed at \`${what}\`:\n${output.trim()}`); this.output = output; }
}

/** Cloudflare through Wrangler, with the login that Wrangler has. `root` is where the workspace of Skymote is. */
export class Wrangler implements Cloud {
  readonly #root: string; readonly #profile: readonly string[]; readonly #cache: string;
  constructor(root: string, profile: string | undefined) {
    this.#root = root; this.#profile = profile === undefined ? [] : ["--profile", profile];
    // Wrangler would write beside its own code, which may be read-only. It remembers the account there, so each profile has its own.
    this.#cache = path.join(process.env["XDG_CACHE_HOME"] || path.join(homedir(), ".cache"), "skymote", `wrangler-${profile ?? "default"}`);
  }

  async live(worker: string): Promise<Live | undefined> {
    const status = await this.#unless(/\[code: 10007\]/, ["deployments", "status", "--json", "--name", worker]);
    if (status === undefined) return undefined;
    const { versions } = JSON.parse(status) as { versions: { version_id: string; percentage: number }[] };
    if (versions.length !== 1) throw new Error(`${worker} has ${versions.length} active versions. Finish that deployment first`);
    const id = versions[0]!.version_id, version = JSON.parse(await this.#run(["versions", "view", id, "--json", "--name", worker])) as { resources: { bindings: Live["bindings"]; script_runtime: Live["runtime"] } };
    return { id, bindings: version.resources.bindings, runtime: version.resources.script_runtime };
  }
  async secrets(worker: string) { return (JSON.parse(await this.#run(["secret", "list", "--format", "json", "--name", worker])) as { name: string }[]).map((s) => s.name); }
  async hasBucket(bucket: string) { return (await this.#unless(/\[code: 10006\]/, ["r2", "bucket", "info", bucket, "--json"])) !== undefined; }
  async createBucket(bucket: string) { await this.#run(["r2", "bucket", "create", bucket]); }
  get(bucket: string, key: string) { return this.#unless(/The specified key does not exist/, ["r2", "object", "get", `${bucket}/${key}`, "--pipe", "--remote"]); }
  async put(bucket: string, key: string, file: string) { await this.#run(["r2", "object", "put", `${bucket}/${key}`, "--file", file, "--remote"]); }

  build(config: WorkerConfig) {
    return this.#with(config, async (file, directory) => {
      const out = path.join(directory, "out");
      await this.#run(["deploy", "--dry-run", "--outdir", out, "-c", file]);
      // Maps and the README contain paths and times. In the code only the way from the configuration to the source depends
      // on the place; without it the same source has the same digest everywhere.
      const way = `${path.relative(realpathSync(directory), realpathSync(this.#root))}/`;
      const parts = readdirSync(out).filter((name) => !/\.map$|^README\.md$/.test(name)).sort();
      const read = (name: string) => { const data = readFileSync(path.join(out, name)); return name.endsWith(".js") ? data.toString("utf8").replaceAll(way, "") : data; };
      return sha256(canonical(parts.map((name) => [name, sha256(read(name))])));
    });
  }
  async deploy(config: WorkerConfig, message: string, secretsFile?: string) {
    await this.#with(config, (file) => this.#run(["deploy", "-c", file, "--message", message, ...(secretsFile === undefined ? [] : ["--secrets-file", path.resolve(secretsFile)])]));
  }

  async #with<T>(config: WorkerConfig, work: (file: string, directory: string) => Promise<T>): Promise<T> {
    const directory = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "skymote-apply-")), file = path.join(directory, "wrangler.json");
    try { writeFileSync(file, JSON.stringify(config)); return await work(file, directory); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
  /** The output, or nothing if it failed because of what is `absent`. */
  async #unless(absent: RegExp, args: string[]): Promise<string | undefined> {
    try { return await this.#run(args); } catch (error) { if (error instanceof Failed && absent.test(error.output)) return undefined; throw error; }
  }
  #run(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(this.#root, "node_modules/wrangler/bin/wrangler.js"), ...args, ...this.#profile],
        { cwd: this.#root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0", WRANGLER_SEND_METRICS: "false", WRANGLER_CACHE_DIR: this.#cache } });
      let out = "", all = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => { out += d; all += d; }); child.stderr.setEncoding("utf8").on("data", (d: string) => { all += d; });
      child.on("error", reject).on("close", (code) => (code === 0 ? resolve(out) : reject(new Failed(args.slice(0, 3).join(" "), all))));
    });
  }
}

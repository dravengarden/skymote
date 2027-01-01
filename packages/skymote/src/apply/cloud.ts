import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Problem } from "../problem.ts";
import { canonical, sha256 } from "./directory.ts";

/** A configuration for Wrangler. */
export type WorkerConfig = { readonly name: string; readonly [key: string]: unknown };
/** The version of a Worker that answers now. */
export interface Live {
  readonly id: string;
  readonly bindings: readonly ({ readonly name: string; readonly type: string } & Record<string, unknown>)[];
  readonly runtime: Readonly<Record<string, unknown>>;
}
/** A bundled Worker: the files to upload, of which `index.js` is the entry, and their digest. */
export interface Program { readonly digest: string; readonly files: ReadonlyMap<string, Uint8Array> }
/** What `apply` needs from Cloudflare. "Not there" is an answer; everything else that goes wrong throws. */
export interface Cloud {
  live(worker: string): Promise<Live | undefined>;
  hasBucket(bucket: string): Promise<boolean>;
  createBucket(bucket: string): Promise<void>;
  get(bucket: string, key: string): Promise<string | undefined>;
  put(bucket: string, key: string, data: Uint8Array): Promise<void>;
  /** Bundle a Worker. `sources` are directories its code comes from, besides Skymote. */
  build(config: WorkerConfig, sources?: readonly string[]): Promise<Program>;
  /** Upload exactly this program. Returns the address, if it has one. */
  deploy(config: WorkerConfig, program: Program, message: string): Promise<string | undefined>;
  /** Delete a Worker with everything it has stored. */
  remove(worker: string): Promise<void>;
}
/** What `machines add` needs. */
export interface Secrets {
  secrets(worker: string): Promise<string[]>;
  putSecret(worker: string, name: string, value: string): Promise<void>;
  removeSecret(worker: string, name: string): Promise<void>;
}

/** The kinds of files that Wrangler puts beside the code. */
const RULES = [{ type: "CompiledWasm", globs: ["**/*.wasm"] }, { type: "Text", globs: ["**/*.txt", "**/*.html", "**/*.sql"] }, { type: "Data", globs: ["**/*.bin"] }];

class Failed extends Problem {
  readonly output: string;
  constructor(what: string, output: string) { super("cloudflare", `Wrangler failed at \`${what}\`:\n${output.trim()}`); this.output = output; }
}

/** Cloudflare through Wrangler, with the login that Wrangler has. `root` is where the workspace of Skymote is. */
export class Wrangler implements Cloud, Secrets {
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
  async put(bucket: string, key: string, data: Uint8Array) {
    await this.#within(async (directory) => { const file = path.join(directory, "data"); writeFileSync(file, data); await this.#run(["r2", "object", "put", `${bucket}/${key}`, "--file", file, "--remote"]); });
  }

  build(config: WorkerConfig, sources: readonly string[] = []) {
    return this.#with(config, async (file, directory) => {
      const out = path.join(directory, "out"), from = realpathSync(directory);
      await this.#run(["deploy", "--dry-run", "--outdir", out, "-c", file]);
      // Maps and the README contain paths and times. In the code only the way from the configuration to the source depends
      // on the place; without it the same source has the same digest everywhere.
      const ways = [...sources, this.#root].map((source) => `${path.relative(from, realpathSync(source))}/`).sort((a, b) => b.length - a.length);
      const names = readdirSync(out).filter((name) => !/\.map$|^README\.md$/.test(name)).sort();
      const files = new Map(names.map((name): [string, Uint8Array] => {
        const data = readFileSync(path.join(out, name));
        return [name, name.endsWith(".js") ? Buffer.from(ways.reduce((text, way) => text.replaceAll(way, ""), data.toString("utf8"))) : data];
      }));
      if (!files.has("index.js")) throw new Error(`Wrangler built ${names.join(", ") || "nothing"}, and no index.js`);
      return { digest: sha256(canonical([...files].map(([name, data]) => [name, sha256(data)]))), files };
    });
  }
  deploy({ alias: _a, define: _d, ...config }: WorkerConfig, { files }: Program, message: string) {
    return this.#with({ ...config, main: "program/index.js", no_bundle: true, find_additional_modules: true, base_dir: "program", rules: RULES } as WorkerConfig, async (file, directory) => {
      mkdirSync(path.join(directory, "program"));
      for (const [name, data] of files) writeFileSync(path.join(directory, "program", name), data);
      return (await this.#run(["deploy", "-c", file, "--message", message])).match(/https:\/\/[\w.-]+\.workers\.dev/)?.[0];
    });
  }
  async remove(worker: string) { await this.#run(["delete", "--name", worker, "--force"]); }
  async putSecret(worker: string, name: string, value: string) { await this.#run(["secret", "put", name, "--name", worker], value); }
  async removeSecret(worker: string, name: string) { await this.#run(["secret", "delete", name, "--name", worker]); }

  #with<T>(config: WorkerConfig, work: (file: string, directory: string) => Promise<T>): Promise<T> {
    return this.#within((directory) => { const file = path.join(directory, "wrangler.json"); writeFileSync(file, JSON.stringify(config)); return work(file, directory); });
  }
  async #within<T>(work: (directory: string) => Promise<T>): Promise<T> {
    const directory = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "skymote-apply-"));
    try { return await work(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
  /** The output, or nothing if it failed because of what is `absent`. */
  async #unless(absent: RegExp, args: string[]): Promise<string | undefined> {
    try { return await this.#run(args); } catch (error) { if (error instanceof Failed && absent.test(error.output)) return undefined; throw error; }
  }
  #run(args: string[], input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(this.#root, "node_modules/wrangler/bin/wrangler.js"), ...args, ...this.#profile],
        { cwd: this.#root, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0", WRANGLER_SEND_METRICS: "false", WRANGLER_CACHE_DIR: this.#cache } });
      child.stdin.on("error", () => {}).end(input ?? ""); // it may not read this
      let out = "", all = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => { out += d; all += d; }); child.stderr.setEncoding("utf8").on("data", (d: string) => { all += d; });
      child.on("error", reject).on("close", (code) => (code === 0 ? resolve(out) : reject(new Failed(args.slice(0, 3).join(" "), all))));
    });
  }
}

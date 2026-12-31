// Make the command one program that needs neither Node nor Nix, and pack it with acp-cli. It is for the system it runs on.
// Usage: node scripts/build.ts [directory]
import { execFileSync } from "node:child_process"; import { createHash } from "node:crypto"; import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs"; import path from "node:path";
import clients from "../nix/acp-cli.json" with { type: "json" };

const root = path.resolve(import.meta.dirname, ".."), out = path.resolve(process.argv[2] ?? path.join(root, "dist")), system = `${process.arch === "x64" ? "x86_64" : "aarch64"}-${process.platform}` as keyof typeof clients.builds;
const client = clients.builds[system]; if (!client) throw new Error(`There is no acp-cli for ${system}`);
const folder = path.join(out, "skymote"); rmSync(out, { recursive: true, force: true }); mkdirSync(folder, { recursive: true });
const run = (command: string, args: string[]) => execFileSync(command, args, { cwd: root, stdio: ["ignore", "inherit", "inherit"] });

// Without the last two it would obey a .env or bunfig.toml in whatever directory it is started, and send the token to an address from there.
run("bun", ["build", "--compile", "--minify", `--target=bun-${process.platform}-${process.arch}${process.arch === "x64" ? "-baseline" : ""}`, `--outfile=${folder}/skymote`, "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "packages/skymote/bin/skymote.ts"]);

const response = await fetch(`https://github.com/dravengarden/acp-cli/releases/download/v${clients.version}/acp-cli-${client.target}.tar.gz`); if (!response.ok) throw new Error(`acp-cli: HTTP ${response.status}`);
const archive = Buffer.from(await response.arrayBuffer()), found = createHash("sha256").update(archive).digest("hex"); if (found !== client.sha256) throw new Error(`acp-cli has the hash ${found}`);
const file = path.join(out, "acp-cli.tar.gz"); writeFileSync(file, archive); run("tar", ["-xzf", file, "-C", folder, "acp-cli"]); rmSync(file);
copyFileSync(path.join(root, "LICENSE"), path.join(folder, "LICENSE"));
run("tar", ["-czf", path.join(out, `skymote-${system}.tar.gz`), "-C", out, "skymote"]);

/**
 * What a sandbox may ask of npm and GitHub: the same as `runner/fetch/src/route.rs`, which is reviewed and tested against
 * hostile requests. Read only, with a request built anew, so that a token which a program brings along goes nowhere.
 */
export const NPM = "registry.npmjs.org", GITHUB = "github.com";
const DISCOVERY = "/info/refs?service=git-upload-pack", MAX_REQUEST = 1024 * 1024;

/** One part of a path. Not `.` or `..`, and nothing that a server could read in another way. */
const plain = (part: string) => part.length <= 214 && /^[\w.~-]+$/.test(part) && !/^\.+$/.test(part);

/** The path to ask for instead, or nothing if it is not allowed. */
export function route(host: string, method: string, target: string): string | undefined {
  if (host === NPM) return method === "GET" && npm(target) ? target : undefined;
  if (host !== GITHUB) return undefined;
  const [, owner, name, rest] = /^\/([^/]*)\/([^/]*)(\/.*)$/s.exec(target) ?? [];
  if (owner === undefined || name === undefined) return undefined;
  const repo = name.replace(/\.git$/, "");
  const known = (method === "GET" && rest === DISCOVERY) || (method === "POST" && rest === "/git-upload-pack");
  return known && plain(owner) && plain(repo) ? `/${owner}/${repo}.git${rest}` : undefined;
}
/** `name`, `@scope/name` or `@scope%2fname`, and after it perhaps `/-/file.tgz`. */
function npm(target: string): boolean {
  const cut = target.indexOf("/-/"), name = target.slice(1, cut < 0 ? undefined : cut), file = cut < 0 ? undefined : target.slice(cut + 3);
  const scoped = /^@([^/%]+)(?:\/|%2f)([^/%]+)$/i.exec(name);
  const good = target.startsWith("/") && (scoped ? plain(scoped[1]!) && plain(scoped[2]!) && scoped[2] !== "-" : plain(name) && name !== "-");
  return good && (file === undefined || (file.endsWith(".tgz") && plain(file)));
}
/** After a rename GitHub answers git's first request with the new address. Only that is passed on. */
export function renamed(location: string | null): string | undefined {
  const at = location?.startsWith(`https://${GITHUB}/`) ? location.slice(`https://${GITHUB}`.length) : undefined;
  return at?.endsWith(DISCOVERY) ? route(GITHUB, "GET", at) : undefined;
}

const pick = (from: Headers, names: readonly string[]) => { const to = new Headers(); for (const name of names) { const value = from.get(name); if (value !== null && value.length <= 1024) to.set(name, value); } return to; };
const refuse = (why: string) => new Response(`Skymote: ${why}\n`, { status: 403 });

export async function download(request: Request, send: (url: string, init: RequestInit) => Promise<Response> = fetch): Promise<Response> {
  // The host comes from a header that the program chooses. It decides which rules hold and where the request goes, so nothing can be mixed.
  const url = new URL(request.url), target = url.pathname + url.search, to = url.protocol === "https:" && url.port === "" ? route(url.hostname, request.method, target) : undefined;
  if (to === undefined) return refuse("only public npm packages and public GitHub repositories can be read");
  const headers = pick(request.headers, ["accept", "content-type", "content-encoding", "git-protocol"]);
  headers.set("user-agent", url.hostname === GITHUB ? "git/2.50 (skymote)" : "skymote");
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (request.method === "POST") {
    const parts: Uint8Array[] = []; let size = 0;
    for await (const part of request.body ?? []) { size += part.byteLength; if (size > MAX_REQUEST) return refuse("this request is too large"); parts.push(part); }
    body = new Uint8Array(size); let at = 0; for (const part of parts) { body.set(part, at); at += part.byteLength; }
  }
  const answer = await send(`https://${url.hostname}${to}`, { method: request.method, headers, redirect: "manual", ...(body ? { body } : {}) });
  if (answer.status >= 300 && answer.status < 400 && answer.status !== 304) {
    const now = url.hostname === GITHUB && request.method === "GET" ? renamed(answer.headers.get("location")) : undefined;
    await answer.body?.cancel();
    return now === undefined ? refuse("redirects are not followed") : new Response(null, { status: answer.status, headers: { location: `https://${GITHUB}${now}` } });
  }
  return new Response(answer.body, { status: answer.status, headers: pick(answer.headers, ["content-type", "etag"]) });
}

/** Where the tools of the base come from. apt checks the signatures. No command of a model ever runs there. */
export const DEBIAN = "deb.debian.org";
export async function debian(request: Request, send: (url: string, init: RequestInit) => Promise<Response> = fetch): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname !== DEBIAN || !["GET", "HEAD"].includes(request.method)) return refuse("not a package of Debian");
  return send(`https://${DEBIAN}${url.pathname}`, { method: request.method, headers: pick(request.headers, ["range", "if-range", "if-modified-since"]) });
}

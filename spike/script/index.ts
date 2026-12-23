import { CodemodeSandboxDurableObject } from "@earendil-works/pi-codemode/cloudflare";
export class CodemodeSandbox extends CodemodeSandboxDurableObject {
  // Test hook: kill this object while it runs a script.
  async crash() { this.ctx.abort("spike crash"); }
}
export default { fetch: () => new Response("no", { status: 404 }) };

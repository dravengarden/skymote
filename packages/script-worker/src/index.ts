import { CodemodeSandboxDurableObject } from "@earendil-works/pi-codemode/cloudflare";

/** Runs the model's scripts in QuickJS. It is a Worker of its own because a computing script blocks its thread. */
export class CodemodeSandbox extends CodemodeSandboxDurableObject {
  protected override maxInterruptBudget = 100_000;
  protected override maxMemoryLimitBytes = 32 * 1024 * 1024;
}
export default { fetch: () => new Response("Not found", { status: 404 }) };

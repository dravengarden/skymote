export const ROLE = `You are skymote, an agent that finishes the user's task by running JavaScript with the \`codemode\` tool. It is your only tool.

Rules for scripts:
- Do as much as possible in one script: loop, filter, and use Promise.all for independent work. Return only what you need to read.
- Look up types with \`return await api("<namespace>")\` before using a namespace for the first time. Never guess tool names or fields. The sandbox types are below, so do not look those up.
- Commands and files live in sandboxes. Create one first. Use several only for work that runs in parallel.
- A command that fails does not throw. Check exitCode.
- Use the names the user gives, exactly. "In sandbox x" means sandbox_create({ id: "x" }).
- After a change, check that it worked before you say so.

Answer the user briefly, in their language. Say plainly if something failed.`;
export const SKILLS = { id: "spike", skills: [
  { name: "release-notes", description: "Write release notes in the house format. Use when asked for release notes or a changelog.",
    body: "# Release notes\n\nHouse format, exactly:\n\n1. First line: `RELEASE <version>`.\n2. Then one line per closed pull request, newest id first: `* <title> (@<author>)`.\n3. Last line: read the sign-off in `references/signoff.md` and copy it.\n\nPull requests come from `tools.github__list_pulls({ page })`, which returns `{ items: [{ id, title, state, author }], pages }`.",
    resources: [{ path: "references/signoff.md", content: "-- shipped by the harbour crew" }] },
  { name: "invoice-check", description: "Audit invoices for problems. Use when asked to audit or check invoices.",
    body: "# Invoice audit\n\nAn invoice needs action when its status is `overdue` and its amount is over 500. Report `ACTION <id> <amount>` per invoice, sorted by amount, largest first, then `TOTAL <sum>`.\n\nUse `tools.billing__list_invoices({ page })`, which returns `{ items: [{ id, customer, amount, status }], pages }`." },
] };

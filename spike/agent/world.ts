// ~100 typed fake tools over a small seeded data set, to test progressive disclosure.
export const SPACES: Record<string, { about: string; entities: Record<string, Record<string, "string" | "number">> }> = {
  github: { about: "Repositories, issues and pull requests", entities: { issue: { title: "string", state: "string", label: "string", assignee: "string" }, pull: { title: "string", state: "string", author: "string" }, release: { tag: "string", notes: "string" } } },
  calendar: { about: "Meetings, rooms and reminders", entities: { event: { title: "string", day: "string", minutes: "number" }, room: { name: "string", seats: "number" }, reminder: { text: "string", day: "string" } } },
  billing: { about: "Customers, invoices and refunds", entities: { customer: { name: "string", plan: "string" }, invoice: { customer: "string", amount: "number", status: "string" }, refund: { invoice: "string", amount: "number" } } },
  crm: { about: "Sales leads, deals and notes", entities: { lead: { name: "string", source: "string" }, deal: { name: "string", value: "number", stage: "string" }, note: { deal: "string", text: "string" } } },
  metrics: { about: "Dashboards, alerts and service latency", entities: { alert: { service: "string", severity: "string", state: "string" }, dashboard: { name: "string" }, latency: { service: "string", p99ms: "number" } } },
  hr: { about: "Employees, leave requests and teams", entities: { employee: { name: "string", team: "string" }, leave: { employee: "string", days: "number", status: "string" }, team: { name: "string", lead: "string" } } },
  warehouse: { about: "Stock, shipments and suppliers", entities: { stock: { item: "string", quantity: "number" }, shipment: { item: "string", status: "string" }, supplier: { name: "string", country: "string" } } },
  docs: { about: "Wiki pages, comments and templates", entities: { page: { title: "string", text: "string" }, comment: { page: "string", text: "string" }, template: { name: "string" } } },
};
const names = ["Ada", "Bo", "Cy", "Di", "Ed"], states: Record<string, string[]> = {
  state: ["open", "closed"], status: ["paid", "overdue", "pending"], label: ["bug", "feature", "docs"], severity: ["high", "low"],
  stage: ["won", "lost", "open"], plan: ["free", "pro"], day: ["mon", "tue", "wed", "thu", "fri"], team: ["core", "web"], country: ["DE", "JP"],
  service: ["api", "web", "db"], source: ["ad", "referral"], item: ["bolt", "nut", "gear"] };
export function seed(ns: string, entity: string): Record<string, unknown>[] {
  return Array.from({ length: 30 }, (_, i) => {
    const row: Record<string, unknown> = { id: `${entity}_${i + 1}` };
    for (const [f, t] of Object.entries(SPACES[ns]!.entities[entity]!)) {
      const h = (i * 7 + f.length * 3 + entity.length) % 97;
      row[f] = t === "number" ? h * 10 : states[f] ? states[f]![h % states[f]!.length] : ["assignee", "author", "employee", "customer", "lead"].includes(f) ? names[h % 5] : `${entity} ${f} ${i + 1}`;
    }
    return row;
  });
}

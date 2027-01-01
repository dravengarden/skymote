import agent from "skymote/agent";
import type { Agent } from "./agent.ts";
import { Calls } from "./connections/calls.ts";
import type { Offer, Server } from "./connections/definitions.ts";
import { extension } from "./connections/extension.ts";
import { equal } from "@earendil-works/pi-schema";
import { DurableObject } from "cloudflare:workers";
import { RemoteCodemodeSandbox } from "@earendil-works/pi-codemode/portable";
import { createModels, type Provider } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, hook, LiveDoc, ROOT_CONVERSATION_ID, ToolTask, type ConversationView, type RunFailure, type ToolRegistration } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { withDeadline } from "@skymote/sandbox";
import { PiHarness, skills, type PiModel } from "agents/harness/pi";
import { Lifecycle, LifecycleCapability, type LifecycleJobContext, type LifecycleJobOutcome } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { r2, type SkillSource } from "agents/skills";
import type { ContentBlock, SessionUpdate, StateUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { Subscribers } from "./acp/subscribers.ts";
import { messageOf, PROMPT_ENTRY, type Source, type State } from "./acp/updates.ts";
import { budgetMeta, checkPrice, type Figures, type Refused } from "./budget.ts";
import type { Env } from "./env.ts";
import { entriesOf, type End, type Entry } from "./events.ts";
import { metered, mostOf } from "./meter.ts";
import { checkParts, partsFor, tell, type Part, type PartExtension } from "./part.ts";
import { INSTRUCTIONS, roleOf, skillsSection } from "./prompt.ts";
import { limitScript } from "./script-options.ts";
import { PROVIDER_ID, providerOf } from "./provider.ts";
import { DIRECTORY_LIMITS, keepMs } from "./sessions.ts";
import { isHosted } from "./host.ts";
import { treasuryOf } from "./treasury.ts";
import { sandbox, SANDBOX_PART } from "./tools.ts";

const MB = 1024 * 1024;
export const SESSION_LIMITS = { scriptMs: 60 * 60_000, scriptOutputTokens: 10_000, turns: 50, promptChars: 200_000, warnBytes: 500 * MB, maxBytes: 1024 * MB, skillMs: 30_000, abortMs: 30_000, partMs: 45_000, signMs: 5 * 60_000 };
export type PromptResult = { readonly operationId: string; readonly warning?: string } | { readonly refused: string; readonly budget?: Refused["budget"] };
/** Where a prompt of an ACP client went. */
export type Insertion = { readonly messageId: string } | { readonly refused: string; readonly budget?: Refused["budget"] } | { readonly cancelled: true } | { readonly unwatched: true };
type PromptOptions = { operationId: string; steer?: boolean; instructions?: string; blocks?: ContentBlock[] };
const FULL = "This session is full. Start a new one.", NO_TIME = "This session has no active time left today, or it was deleted";

/** The durable jobs of a session: its expiry, and the last updates of a run if the object ends before they are delivered. */
class SessionJobs extends LifecycleCapability {
  readonly #started: () => void; readonly #expire: () => Promise<number | undefined>; readonly #told: () => boolean;
  constructor(started: () => void, expire: () => Promise<number | undefined>, told: () => boolean) { super("skymote"); this.#started = started; this.#expire = expire; this.#told = told; }
  override onStart() { this.#started(); }
  /** The directory knows the real time. If this one is too early, it is moved then. It is too late only after `keepDays` became shorter. */
  async ensureExpiry(ms: number) { const job = this.lifecycle.jobs.get("expire"); if (!job || job.time > Date.now() + ms) await this.lifecycle.jobs.push({ id: "expire", fn: "expire", time: Date.now() + ms }); }
  /** Wake the object again until `told`. */
  async ensureTold() { await this.lifecycle.jobs.push({ id: "tell", fn: "tell", time: Date.now() + 60_000 }); }
  async told() { if (this.lifecycle.jobs.get("tell")) await this.lifecycle.jobs.cancel("tell"); }
  async onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome | void> {
    if (context.job.fn === "tell") return this.#told() ? undefined : { rescheduleAt: Date.now() + 60_000 }; // the start has begun with it
    if (context.job.fn !== "expire") return;
    const at = await this.#expire();
    return at === undefined ? undefined : { rescheduleAt: at };
  }
  onJobError(): LifecycleJobOutcome { return { rescheduleAt: Date.now() + 60 * 60_000 }; }
}

/** One conversation, in an object named `<user>/<session id>`. Pi runs the loop; this class sets it up and limits it. */
export class Session extends DurableObject<Env> {
  /** A getter, because the harness below reads it while the object is constructed. */
  protected get limits() { return { ...SESSION_LIMITS, ...this.agent.limits }; }
  /** `agent.ts` of the deployment. */
  protected get agent(): Agent { return agent; }
  #ai?: ReturnType<typeof createAI>;
  #made?: PartExtension[];
  #codemode?: ToolRegistration;
  #following?: Promise<void>;
  #erasing = false;
  #erased = false;
  #timeUp = false;
  /** Prompts and cancellations, one after the other, so that they take effect in the order in which they came. */
  #order: Promise<unknown> = Promise.resolve();
  /** Resolved at the next change of the conversation or of what the session does. */
  #change = Promise.withResolvers<void>();
  #view: ConversationView | undefined;
  /** Whose limit stopped this run. */
  #broke: Refused["budget"] | undefined;
  /** What was told last about the cost. */
  #cost: Source["cost"];
  #state: State = { version: 0, update: { state: "idle" } };

  protected readonly harness = new PiHarness({
    harness: async ({ storage, context, instrument }) => {
      const models = createModels();
      models.setProvider(metered(this.provider(), () => checkPrice(this.env.PRICE), {
        reserve: async (micros) => {
          const reservation = await treasuryOf(this.env).reserve(this.#user(), micros);
          if ("refused" in reservation) this.#broke = reservation.budget; else this.#costs(micros, reservation.figures);
          return reservation;
        },
        settle: async (hour, reserved, actual) => { this.#costs(actual - reserved, await treasuryOf(this.env).settle(this.#user(), hour, reserved, actual) ?? undefined); this.#tellCosts(); } }));
      const { registry, codemode } = await this.#registry();
      this.#codemode = codemode;
      return Harness.open(storage, instrument({ models, registry, settings: { toolExecution: "sequential", afterFailedRun: "continue" } }), context);
    },
    defaults: { model: this.model(), maxTurns: this.limits.turns },
  });
  readonly #jobs = new SessionJobs(() => this.#started(), async () => {
    const expiry = await this.#directory().expire(this.#id());
    return expiry === "gone" ? undefined : expiry.at;
  }, () => this.ctx.storage.kv.get("activeFrom") === undefined);
  protected readonly lifecycle = Lifecycle.install(this).use(this.harness).use(this.#jobs);

  readonly #source = (() => {
    const session = this;
    return {
      get view() { return session.#view; },
      get state() { return session.#state; },
      get cost() { return session.#cost ?? session.#tellCosts(); },
      page: async (after: number) => {
        const page = await session.harness.session().entries({ order: "ascending", minEntryId: (after + 1) as never }, 50);
        return { records: page.items, more: page.items.length === 50 };
      },
    } satisfies Source;
  })();
  readonly #subscribers = new Subscribers(this.#source, {
    unavailable: (client) => this.withdrawTools(client),
    deliver: (client, updates) => this.env.CONNECTION.getByName(client).deliver(this.#id(), updates), drop: (client) => this.env.CONNECTION.getByName(client).drop() }, this.ctx.storage.kv);

  // What a deployment or a test can replace.
  protected model(): PiModel { return this.env.PROVIDER ? { provider: PROVIDER_ID, id: this.env.MODEL } : this.#workersAI()(this.env.MODEL as never); }
  /** The only provider. The session puts the meter around it. */
  protected provider(): Provider {
    const { PROVIDER: setting, MODEL } = this.env;
    return setting ? providerOf(setting, MODEL, () => (this.env as unknown as Record<string, string | undefined>)[setting.secret]) : this.#workersAI().provider;
  }
  protected skillSources(): SkillSource[] { return [r2(this.env.SKILLS, this.env.RELEASE === undefined ? {} : { prefix: `releases/${this.env.RELEASE}/skills/` })]; }
  /** What the agent can do, apart from running scripts. */
  protected parts(): readonly Part[] { return this.agent.parts ?? [sandbox()]; }
  get #parts() {
    return (this.#made ??= partsFor(this.parts(), { env: this.env, user: this.#user(), store: this.ctx.storage, loadSkill: (name, signal) => this.#skillFiles(name, signal) }));
  }

  /** Counted in the same way as in `Treasury`: what a request can cost at most stays, unless its real cost becomes known. */
  #costs(micros: number, figures: Figures | undefined) {
    const kv = this.ctx.storage.kv, before = kv.get<{ micros: number }>("cost")?.micros ?? 0;
    if (!this.#erasing) kv.put("cost", { micros: before + micros, ...(figures ? { figures } : {}) });
  }
  /** Other conversations of the same host's session spend from the same allowance. */
  async #refresh() {
    const figures = await withDeadline(5000, undefined, "figures", () => treasuryOf(this.env).figures(this.#user()));
    if (figures && this.ctx.storage.kv.get("cost") !== undefined) { this.#costs(0, figures); this.#tellCosts(); }
  }
  #tellCosts(): Source["cost"] {
    const cost = this.ctx.storage.kv.get<{ micros: number; figures?: Figures }>("cost");
    if (!cost) return undefined;
    const update = { sessionUpdate: "usage_update" as const, cost: { amount: cost.micros / 1e6, currency: "USD" }, ...(cost.figures ? { _meta: { "skymote/spending": cost.figures } } : {}) };
    if (JSON.stringify(update) !== JSON.stringify(this.#cost?.update)) { this.#cost = { version: (this.#cost?.version ?? 0) + 1, update }; this.#changed(); }
    return this.#cost;
  }

  // Calls from the Worker, which has checked that the session exists.

  prompt(text: string, options: PromptOptions): Promise<PromptResult> { return this.#inOrder(() => this.#admit(text, options)); }
  async #admit(text: string, options: PromptOptions): Promise<PromptResult> {
    if (!this.#fits(text)) return { refused: this.#size() };
    const bytes = this.ctx.storage.sql.databaseSize;
    if (bytes > this.limits.maxBytes) return { refused: FULL };
    // Asked before anything is written, so that a late prompt cannot bring a deleted session back.
    if (this.#erasing || this.#timeUp || (await this.#directory().allowance(this.#id())) <= 0) return { refused: NO_TIME };
    const broke = await treasuryOf(this.env).refusal(this.#user(), mostOf(checkPrice(this.env.PRICE), text));
    if (broke !== null) return broke;
    const kv = this.ctx.storage.kv, named = kv.get("begun") ? undefined : await this.#directory().begin(this.#id(), (text.trim().split("\n")[0] ?? "").slice(0, 80));
    if (named === null) return { refused: NO_TIME };
    await this.#open(options.instructions);
    await this.#jobs.ensureExpiry(keepMs(this.env.KEEP_DAYS));
    if (named) {
      kv.put("begun", true);
      await this.tell([{ sessionUpdate: "session_info_update", title: named.title, updatedAt: new Date(named.updatedAt).toISOString() }]);
    }
    await this.#useModel();
    const newest = await this.#newestEntry(); // read first: a quick run is over before anyone could watch it
    // Before Pi has the prompt, because Pi continues by itself after a crash, and then somebody has to accompany it.
    // Accounting can still be finishing after Pi has cancelled the previous run.
    if (kv.get("offered") && !await this.harness.session().busy()) {
      const { servers } = kv.get<Offer>("offered")!;
      this.#install(servers);
      kv.put("active", servers);
    }
    if (kv.get("activeSince") === undefined) {
      kv.put("activeSince", Date.now());
      if (kv.get("activeFrom") === undefined) kv.put("activeFrom", newest);
    }
    let receipt;
    try {
      receipt = await this.harness.submit(text, { operationId: options.operationId, whenBusy: options.steer ? "steer" : "followUp",
        ...(options.blocks ? { entry: { kind: PROMPT_ENTRY, data: { prompt: options.blocks } as never } } : {}) });
    } catch (error) { void this.#rest(); throw error; }
    this.#follow(newest);
    return { operationId: receipt.operationId, ...(bytes > this.limits.warnBytes ? { warning: "This session is large. Start a new one soon." } : {}) };
  }

  /** A conversation remembers its model, which another release may have replaced. */
  async #useModel() {
    const kv = this.ctx.storage.kv, { provider, id } = this.model(), name = `${provider} ${id}`, session = this.harness.session();
    if (kv.get("model") === name || await session.busy()) return;
    await session.setModel({ provider, id });
    kv.put("model", name);
  }

  #fits(text: string) { return text.trim() !== "" && text.length <= this.limits.promptChars; }
  #size() { return `A prompt has 1 to ${this.limits.promptChars} characters`; }

  /** Pi creates the conversation at its first use, so everything that uses it comes through here. */
  async #open(instructions?: string) {
    await this.lifecycle.start();
    await this.harness.pi();
    await this.harness.root({ agent: { modelTools: [this.#codemode!], ...(instructions ? { instructions } : {}) } });
  }
  #inOrder<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#order.then(work);
    this.#order = result.catch(() => {});
    return result;
  }

  // Calls from an ACP connection.

  /** A deletion mark takes effect even when erase has to wait for a retry. */
  async #listed() {
    try { return (await this.#directory().get(this.#id())) !== null; }
    catch { return false; }
  }

  /** Tell this client everything from now on, after the history behind the entry `after` if it wants that. `false` if it is gone. */
  async subscribe(client: string, after?: number, servers: Server[] = []): Promise<boolean> {
    // Discovery may have outlived the object. Opening it would recreate Pi's tables and the expiry alarm.
    if (!await this.#listed() || this.#erasing) return false;
    await this.#open();
    if (this.#erasing) return false;
    await this.#jobs.ensureExpiry(DIRECTORY_LIMITS.unusedMs);
    if (isHosted(this.#user())) await this.#refresh().catch((error) => console.error("figures", error));
    if (this.#erasing) return false;
    const last = after === undefined ? await this.#newestEntry() : await this.#before(after);
    if (this.#erasing || !await this.#subscribers.add(client, last, after !== undefined)) return false;
    if (!await this.#listed() || this.#erasing) {
      this.#subscribers.discard(client);
      return false;
    }
    if (!this.#subscribers.names.includes(client)) return false; // It may have left during the lookup.
    if (servers.length || this.ctx.storage.kv.get("offered")) {
      this.#calls?.stop();
      this.ctx.storage.kv.put("offered", { client, servers } satisfies Offer);
    }
    return true;
  }
  /** The last place at or before an entry where no call was open: right before a prompt. What is repeated from there replaces itself. */
  async #before(entry: number): Promise<number> {
    for (let end = entry; end > 0; ) {
      const { items } = await this.harness.session().entries({ maxEntryId: end as never }, 50); // the newest first
      const prompt = items.find((e) => e.model?.some((m) => m.role === "user"));
      if (prompt) return Number(prompt.id) - 1;
      if (items.length < 50) break;
      end = Number(items.at(-1)!.id) - 1;
    }
    return 0;
  }
  unsubscribe(client: string) { this.#subscribers.remove(client); }

  /** The runtime can log an RPC exception even if the caller catches it. */
  withdrawTools(client?: string) {
    try { this.withdrawProvider(client); }
    catch { throw new Error("Could not withdraw host tools"); }
  }

  /** Withdraw the provider without interrupting the delivery of final updates. Delete applies to every client. */
  protected withdrawProvider(client?: string) {
    const offer = this.ctx.storage.kv.get<Offer>("offered");
    if (!offer?.client || (client !== undefined && client !== offer.client)) return;
    this.ctx.storage.kv.put("offered", { ...offer, client: "" });
    this.#calls?.stop(false);
  }

  /**
   * Returns when the prompt is in the conversation, which may be only after the current round of work. Can be repeated with
   * the same key at any time, also after a restart: Pi keeps the key as long as the conversation. If the client has `stopped` the
   * work since it sent the prompt, it is only looked up.
   */
  async insert(text: string, options: { key: string; client: string; stopped?: boolean; blocks?: ContentBlock[] }): Promise<Insertion> {
    const operationId = `acp:${options.key}`;
    if (this.#erasing) return { refused: NO_TIME };
    if (!this.#fits(text)) return { refused: this.#size() };
    const refused = await this.#inOrder(async () => {
      // A deleted session is empty, and must stay so.
      if (!this.#exists() && !(await this.#directory().get(this.#id()))) return { refused: NO_TIME };
      if (!this.#subscribers.names.includes(options.client)) return { unwatched: true as const };
      await this.#open();
      if (options.stopped || await this.#submission(operationId)) return undefined;
      try {
        const result = await this.#admit(text, { operationId, steer: true, ...(options.blocks ? { blocks: options.blocks } : {}) });
        return "refused" in result ? result : undefined;
      } catch (error) {
        if (await this.#submission(operationId)) return undefined;
        console.error("prompt", error); // nobody has it, so this is not an unknown outcome
        return { refused: "Skymote failed before it took this prompt" };
      }
    });
    if (refused) return refused;
    for (;;) {
      const change = this.#change.promise, record = await this.#submission(operationId);
      if (record?.entry !== undefined) return { messageId: messageOf(Number(record.entry)) };
      if (record?.status !== "queued") return { cancelled: true };
      await change;
    }
  }
  async #submission(operationId: string) { return (await this.harness.storage()).submissionByRequest(ROOT_CONVERSATION_ID, operationId, BACKGROUND_CONTEXT); }

  /** Whether there was ever a prompt, without creating anything. */
  #exists() { return this.ctx.storage.kv.get("begun") !== undefined || this.ctx.storage.kv.get("activeSince") !== undefined; }

  /** Stop the work and drop the prompts that came before this and still wait. */
  cancel(): Promise<void> { return this.#inOrder(async () => { if (!this.#exists()) return; await this.lifecycle.start(); if (this.#following) await this.abort(); }); }

  /** Stop the work, and tell this client nothing after its end. */
  async close(client: string): Promise<void> {
    // Stop admission immediately. Commit the withdrawal only once cancellation succeeds.
    this.#calls?.stop(false);
    const { version } = this.#state;
    try { await this.cancel(); }
    catch (error) {
      if (this.ctx.storage.kv.get<Offer>("offered")?.client) this.#calls?.resume();
      throw error;
    }
    this.withdrawTools(client);
    // Others may have given it new work already, which is not waited for.
    while (this.#following && this.#state.update.state !== "idle" && (this.#state.stopped?.version ?? 0) <= version) await this.#change.promise;
    await withDeadline(this.limits.abortMs, undefined, "last updates", () => this.#subscribers.settled(client)).catch((error) => console.error("close", error));
    this.unsubscribe(client);
  }

  /** Something that is not part of the conversation. */
  async tell(updates: SessionUpdate[]): Promise<void> {
    await Promise.all(this.#subscribers.names.map(async (name) => {
      try { if (await this.env.CONNECTION.getByName(name).deliver(this.#id(), updates)) return; }
      catch (error) { console.error("tell", error); }
      this.withdrawTools(name);
    }));
  }

  /** Newest entries before `before`, in reading order. `end` says why the last run ended. */
  async entries(before?: number): Promise<{ entries: Entry[]; busy: boolean; end?: End; before?: number }> {
    await this.#open();
    // Looked at first: what is there when nothing runs any more is complete. The end is noted after Pi has finished.
    const busy = await this.harness.session().busy() || this.#following !== undefined, end = busy ? undefined : this.ctx.storage.kv.get<End>("lastEnd");
    const page = await this.harness.session().entries(before === undefined ? {} : { maxEntryId: (before - 1) as never }, 50);
    const records = [...page.items].reverse(), first = Number(records[0]?.id ?? 0);
    return { entries: entriesOf(records), busy, ...(end ? { end } : {}), ...(page.items.length === 50 && first > 1 ? { before: first } : {}) };
  }

  async abort() { await this.#open(); await this.harness.abort(); }

  /**
   * Stop everything and delete all data. Can be repeated after a crash at any point; the directory does that. A step
   * that fails does not prevent the deletion, except `onDelete` of a part.
   */
  async erase(): Promise<void> {
    if (this.#erased) return;
    this.#erasing = true;
    this.withdrawTools();
    const step = (what: string, work: () => Promise<unknown>) => withDeadline(this.limits.abortMs, undefined, what, work).catch((error) => console.error(`erase: ${what}`, error));
    await step("abort", () => this.abort());
    await step("follow", async () => this.#following);
    const clients = this.#subscribers.names;
    await step("last updates", () => this.#subscribers.settled());
    await step("clients", () => Promise.allSettled(clients.map((name) => this.env.CONNECTION.getByName(name).ended(this.#id()))));
    // All of them have their turn. If one fails, what it remembers is still needed, and the directory repeats this.
    const ends = await Promise.allSettled(this.#parts.map((part) => withDeadline(this.limits.partMs, undefined, part.name, async () => part.onDelete?.())));
    const failed = ends.find((end) => end.status === "rejected");
    if (failed) throw failed.reason;
    await step("alarms", () => this.lifecycle.disableAlarms());
    await step("dispose", () => this.lifecycle.dispose());
    await this.ctx.storage.deleteAll();
    this.#erased = true;
  }

  /** An alarm that was already on its way arrives even after `deleteAll`. The SDK would then create its job table again. */
  async alarm(): Promise<void> { if (!this.#erasing) await this.lifecycle.alarm(); }

  /** The object has started. What an earlier one began is continued. */
  #started() {
    const kv = this.ctx.storage.kv, from = kv.get<number>("activeFrom"), ended = kv.get<StateUpdate>("ended");
    if (kv.get("activeSince") !== undefined) return this.#follow();
    if (ended) this.#state = { version: this.#state.version + 1, update: ended }; // also for a client that was away and wants to know how it ended
    if (from !== undefined) this.#subscribers.restore(from);
    void this.#rest();
  }
  /** Nothing is accompanied now. If something still waits, go on; otherwise deliver the end of the last run, and only then forget it. */
  async #rest() {
    const busy = () => this.#following !== undefined || this.#erasing, kv = this.ctx.storage.kv;
    try {
      const waits = await this.#inOrder(async () => { // no prompt can come in between
        if (busy()) return true;
        if ((await this.harness.pending()).length) { this.#follow(); return true; }
        kv.delete("activeSince");
        return false;
      });
      if (waits || kv.get("activeFrom") === undefined) return;
      await this.#subscribers.settled();
      if (busy() || kv.get("activeSince") !== undefined) return;
      kv.delete("activeFrom");
      await this.#jobs.told();
    } catch (error) { console.error("rest", error); }
  }
  /** Accompany the current run: limit its time, send events, and report its use at the end. Continues after a restart. */
  #follow(newest?: number) {
    if (this.#following || this.#erasing) return;
    this.#becomes({ state: "running" });
    this.#following = this.#run(newest).catch((error) => console.error("follow", error)).finally(() => {
      this.#following = undefined;
      if (this.#state.update.state === "running") this.#becomes({ state: "idle", stopReason: "error", error: { code: -32603, message: "The session lost track of its work" } });
      void this.#rest();
    });
  }
  #becomes(update: StateUpdate) { this.#state = { ...this.#state, version: this.#state.version + 1, update }; this.#changed(); }
  /** The user stopped the work, but there is already another prompt. */
  #stoppedOnly() {
    const { version } = this.#state;
    this.#state = { version: version + 2, update: { state: "running" }, stopped: { version: version + 1, update: { state: "idle", stopReason: "cancelled" } } };
    this.#changed();
  }
  #changed() { this.#change.resolve(); this.#change = Promise.withResolvers<void>(); this.#subscribers.wake(); }
  async #run(newest?: number) {
    const kv = this.ctx.storage.kv;
    let since = kv.get<number>("activeSince") ?? Date.now();
    kv.put("activeSince", since);
    // What all clients certainly have. After a crash they are told everything since then again.
    const from = kv.get<number>("activeFrom") ?? newest ?? await this.#newestEntry();
    kv.put("activeFrom", from); kv.delete("ended");
    this.#subscribers.restore(from);
    await this.#jobs.ensureTold(); // Pi's own job ends before this does
    let failure: RunFailure | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined, sign: ReturnType<typeof setInterval> | undefined;
    let watch: Awaited<ReturnType<ReturnType<PiHarness["session"]>["watch"]>> | undefined;
    this.#broke = undefined;
    try {
      // A script can say nothing for an hour, and a client should not take that for the end.
      sign = setInterval(() => { if (this.#state.update.state === "running") this.#becomes({ state: "running" }); }, this.limits.signMs);
      tell(this.#parts, "onRun");
      const allowance = (await this.#directory().allowance(this.#id())) - (Date.now() - since);
      timer = setTimeout(() => { this.#timeUp = true; void this.harness.abort().catch(() => {}); }, Math.max(0, allowance));
      watch = await this.harness.session().watch();
      const view = watch;
      const see = (view: ConversationView) => { this.#view = view; this.#changed(); };
      see(view.value);
      view.start(async (call) => { if (call.kind === "value") see(call.value); });
      do {
        for (let next; (next = (await this.harness.pending())[0]); ) {
          const result = await this.harness.wait(next.operationId);
          // What waited was dropped with the stopped work, so whatever is there now came later.
          if (result.status !== "done" && result.reason === "aborted" && !this.#timeUp && (await this.harness.pending()).length) { see(view.value); this.#stoppedOnly(); }
        }
        const live = await (await this.harness.pi()).snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
        failure = live?.runFailure;
        see(view.value);
        const now = Date.now();
        await this.#directory().used(this.#id(), now - since, this.ctx.storage.sql.databaseSize);
        kv.put("activeSince", since = now);
        // In order with the prompts, so that none can come between the last look and the end.
      } while (!(await this.#inOrder(async () => {
        if ((await this.harness.pending()).length === 0) return this.#end(failure);
        if (failure?.reason === "aborted") this.#stoppedOnly();
        return false;
      })));
    } finally {
      clearTimeout(timer); clearInterval(sign);
      tell(this.#parts, "onIdle");
      await watch?.stop();
    }
  }
  #end(failure: RunFailure | undefined): true {
    const kv = this.ctx.storage.kv, stop = stopOf(failure, this.#timeUp, this.#view), update = { state: "idle", ...stop, ...(this.#broke && stop.stopReason === "error" ? { _meta: budgetMeta(this.#broke) } : {}) } as StateUpdate;
    kv.put("ended", update); kv.put("lastEnd", { reason: stop.stopReason, ..."error" in stop ? { message: stop.error.message } : {} } satisfies End); kv.delete("activeSince");
    this.#tellCosts();
    this.#becomes(update);
    this.#timeUp = false; // from here on the directory refuses, until there is time again
    return true;
  }
  async #newestEntry() { return Number((await this.harness.session().entries({}, 1)).items[0]?.id ?? 0); }

  #installed?: ReturnType<typeof createRegistry>;
  #calls?: Calls;
  #install(servers: Server[]) {
    if (!servers.length && !this.#calls) return;
    this.#calls ??= new Calls(this.ctx.storage, async (server, tool, args, signal) => {
      // Read the current offer after the lookup. A stop or a takeover may have happened while it ran.
      if (!await this.#listed() || signal.aborted || this.#erasing) return { code: "unreachable" };
      const offer = this.ctx.storage.kv.get<Offer>("offered");
      const current = offer?.servers.find(s => s.name === server.name);
      const offered = current?.tools.find(t => t.name === tool.name);
      if (!offer || !current || !equal(offered, tool)) return { code: "incompatible" };
      if (!offer.client) return { code: "unreachable" };
      // E-order keeps read and stop ordered on one stub. Discard it after each read, including exceptions.
      // https://developers.cloudflare.com/durable-objects/api/stub/#description
      const id = crypto.randomUUID(), connection = this.env.CONNECTION.getByName(offer.client);
      const cancel = () => { this.ctx.waitUntil(connection.stopTool(id).catch(() => {})); };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const reply = await connection.hostCall(id, this.#id(), server.name, current.serverId, tool.name, args);
        return signal.aborted ? { code: "unreachable" } : reply;
      } catch { return { code: "unreachable" }; }
      finally { signal.removeEventListener("abort", cancel); }
    });
    this.#calls.stop(Boolean(this.ctx.storage.kv.get<Offer>("offered")?.client));
    this.#installed!.install(extension(servers, this.#calls));
  }

  async #registry() {
    const registry = createRegistry();
    const codemode = createCodemodeExtension({ models: false, maxOutputTokens: this.limits.scriptOutputTokens,
      sandbox: new RemoteCodemodeSandbox({ remote: () => this.env.SCRIPT.getByName(this.ctx.id.name!) }) });
    const tool = codemode.tools![0]!;
    registry.install({
      name: "skymote",
      sections: [{ key: "role", tag: false, render: () => roleOf(this.#parts.some((part) => part.name === SANDBOX_PART), this.agent.prompt) }, ...(INSTRUCTIONS ? [{ key: "deployment", render: () => INSTRUCTIONS }] : [])],
    });
    checkParts(this.#parts, Object.keys(this.env.HOST_TOOLS ?? {}));
    for (const part of this.#parts) registry.install(part);
    registry.install(codemode);
    // After the parts, so that the limits have the last word.
    registry.install({
      name: "skymote.limits",
      hooks: [hook(ToolTask, {
        beforeTool: (call) => call.name === tool.name && !call.parent
          ? { arguments: { ...call.arguments, code: limitScript(String(call.arguments["code"]), { timeoutMs: this.limits.scriptMs, outputTokens: this.limits.scriptOutputTokens }) } } : undefined,
      })],
    });
    await this.#installSkills(registry);
    this.#installed = registry;
    this.#install(this.ctx.storage.kv.get<Server[]>("active") ?? []);
    return { registry, codemode: tool };
  }

  async #installSkills(registry: ReturnType<typeof createRegistry>) {
    const sources = this.skillSources();
    try {
      const extension = await withDeadline(this.limits.skillMs, undefined, "skills", () => skills(sources));
      if (!extension.tools?.length) return;
      const listed = (await Promise.all(sources.map((s) => s.list()))).flatMap((l) => l.ok ? l.value.skills.map((s) => s.skill) : []);
      registry.install({
        ...extension,
        // Scripts call these, not the model; the SDK's own section says otherwise, so it is replaced.
        tools: extension.tools.map((t): ToolRegistration => ({ ...t, callers: ["tools"], execute: (args, api, context) => withDeadline(this.limits.skillMs, context.abortSignal, t.name, async () => t.execute(args, api, context)) })),
        sections: [{ key: "skills", render: () => skillsSection(listed) }],
      });
    } catch (error) { console.error("skills are not available", error); }
  }

  async #skillFiles(name: string, signal: AbortSignal) {
    for (const source of this.skillSources()) {
      const listing = await withDeadline(this.limits.skillMs, signal, "skills", () => source.list());
      const found = listing.ok ? listing.value.skills.find((s) => s.skill.name === name) : undefined;
      if (!found) continue;
      return Promise.all(found.resources.map(async ({ path }) => {
        const file = await withDeadline(this.limits.skillMs, signal, path, () => source.readResource(found.skill.name, path));
        if (!file.ok) throw file.error;
        const { content, encoding } = file.value;
        return { path, data: encoding === "base64" ? Uint8Array.from(atob(content), (c) => c.charCodeAt(0)) : new TextEncoder().encode(content) };
      }));
    }
    throw new Error(`There is no skill "${name}"`);
  }

  #workersAI() { return (this.#ai ??= createAI({ binding: this.env.AI })); }
  #user() { return this.ctx.id.name!.slice(0, this.ctx.id.name!.lastIndexOf("/")); }
  #id() { return this.ctx.id.name!.slice(this.ctx.id.name!.lastIndexOf("/") + 1); }
  #directory() { return this.env.DIRECTORY.getByName(this.#user()); }
}

/** Why the last run ended. */
function stopOf(failure: RunFailure | undefined, timeUp: boolean, view: ConversationView | undefined) {
  const failed = (message: string) => ({ stopReason: "error" as const, error: { code: -32603, message } });
  if (timeUp) return failed("The active time of this session or of today is used up");
  if (!failure) {
    const last = view?.entries.at(-1)?.model?.at(-1);
    return { stopReason: last?.role === "assistant" && last.stopReason === "length" ? "max_tokens" as const : "end_turn" as const };
  }
  if (failure.reason === "aborted") return { stopReason: "cancelled" as const };
  if (failure.reason === "turn_limit") return { stopReason: "max_turn_requests" as const };
  return failed(failure.detail ? `${failure.reason}: ${failure.detail}` : failure.reason);
}

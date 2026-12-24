import { DurableObject } from "cloudflare:workers";
import { RemoteCodemodeSandbox } from "@earendil-works/pi-codemode/portable";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, hook, LiveDoc, ROOT_CONVERSATION_ID, ToolTask, type ConversationView, type RunFailure, type ToolRegistration } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Sandboxes, withDeadline, type Pool } from "@skymote/sandbox";
import { MEMORY_COMMANDS, memoryProvider } from "@skymote/sandbox/memory";
import { runner, throughVpc } from "@skymote/sandbox-runner";
import { PiHarness, skills, type PiModel } from "agents/harness/pi";
import { Lifecycle, LifecycleCapability, type LifecycleJobContext, type LifecycleJobOutcome } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { r2, type SkillSource } from "agents/skills";
import type { ContentBlock, SessionUpdate, StateUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { Subscribers } from "./acp/subscribers.ts";
import { messageOf, PROMPT_ENTRY, type Source } from "./acp/updates.ts";
import type { Env } from "./env.ts";
import { entriesOf, EventFeed, type Entry, type SessionEvent } from "./events.ts";
import { ROLE, skillsSection } from "./prompt.ts";
import { limitScript } from "./script-options.ts";
import { DIRECTORY_LIMITS } from "./sessions.ts";
import { sandboxExtension } from "./tools.ts";

const MB = 1024 * 1024;
export const SESSION_LIMITS = { scriptMs: 60 * 60_000, scriptOutputTokens: 10_000, turns: 50, promptChars: 200_000, warnBytes: 500 * MB, maxBytes: 1024 * MB, skillMs: 30_000, abortMs: 30_000 };
export type PromptResult = { readonly operationId: string; readonly warning?: string } | { readonly refused: string };
/** Where a prompt of an ACP client went. */
export type Insertion = { readonly messageId: string } | { readonly refused: string } | { readonly cancelled: true };
type PromptOptions = { operationId: string; steer?: boolean; instructions?: string; blocks?: ContentBlock[] };
const FULL = "This session is full. Start a new one.", NO_TIME = "This session has no active time left today, or it was deleted";

/** The one durable job of a session: its expiry. It also tells the session when the object has started. */
class SessionJobs extends LifecycleCapability {
  readonly #started: () => void; readonly #expire: () => Promise<number | undefined>;
  constructor(started: () => void, expire: () => Promise<number | undefined>) { super("skymote"); this.#started = started; this.#expire = expire; }
  override onStart() { this.#started(); }
  /** The directory knows the real time. If this one is too early, it is moved then. */
  async ensureExpiry(ms = DIRECTORY_LIMITS.expireMs) { if (!this.lifecycle.jobs.get("expire")) await this.lifecycle.jobs.push({ id: "expire", fn: "expire", time: Date.now() + ms }); }
  async onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome | void> {
    if (context.job.fn !== "expire") return;
    const at = await this.#expire();
    return at === undefined ? undefined : { rescheduleAt: at };
  }
  onJobError(): LifecycleJobOutcome { return { rescheduleAt: Date.now() + 60 * 60_000 }; }
}

/** One conversation, in an object named `<user>/<session id>`. Pi runs the loop; this class sets it up and limits it. */
export class Session extends DurableObject<Env> {
  /** A getter, because the harness below reads it while the object is constructed. */
  protected get limits() { return SESSION_LIMITS; }
  #ai?: ReturnType<typeof createAI>;
  #sandboxes?: Sandboxes;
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
  #state: { version: number; update: StateUpdate } = { version: 0, update: { state: "idle" } };

  protected readonly harness = new PiHarness({
    harness: async ({ storage, context, instrument }) => {
      const models = createModels();
      this.addModels(models);
      const { registry, codemode } = await this.#registry();
      this.#codemode = codemode;
      return Harness.open(storage, instrument({ models, registry, settings: { toolExecution: "sequential", afterFailedRun: "continue" } }), context);
    },
    defaults: { model: this.model(), maxTurns: this.limits.turns },
  });
  readonly #jobs = new SessionJobs(() => { if (this.ctx.storage.kv.get("activeSince") !== undefined) this.#follow(); }, async () => {
    const expiry = await this.#directory().expire(this.#id());
    return expiry === "gone" ? undefined : expiry.at;
  });
  protected readonly lifecycle = Lifecycle.install(this).use(this.harness).use(this.#jobs);

  readonly #source = (() => {
    const session = this;
    return {
      get view() { return session.#view; },
      get state() { return session.#state; },
      page: async (after: number) => {
        const page = await session.harness.session().entries({ order: "ascending", minEntryId: (after + 1) as never }, 50);
        return { records: page.items, more: page.items.length === 50 };
      },
    } satisfies Source;
  })();
  readonly #subscribers = new Subscribers(this.#source, { deliver: (client, updates) => this.env.CONNECTION.getByName(client).deliver(this.#id(), updates) }, this.ctx.storage.kv);

  // What a deployment or a test can replace.
  protected model(): PiModel { return this.#workersAI()(this.env.MODEL as never); }
  protected addModels(models: MutableModels) { models.setProvider(this.#workersAI().provider); }
  protected skillSources(): SkillSource[] { return [r2(this.env.SKILLS)]; }
  protected pools(): Record<string, Pool> {
    const { HAWK, HAWK_TOKEN } = this.env;
    if (HAWK && HAWK_TOKEN) {
      const provider = runner({ connect: throughVpc(HAWK, HAWK_TOKEN) });
      return { hawk: { provider, max: 5, about: "Linux without network, 2 CPUs, 4 GB disk. Has bash, git, node 24, python 3, gcc, make, jq, rg. Only the disk is kept between commands: background processes end with their command." } };
    }
    return { memory: { provider: memoryProvider(), max: 5, about: `Files in memory, for trying things out. It is not a real computer and knows only: ${MEMORY_COMMANDS}` } };
  }
  protected get sandboxes() {
    return (this.#sandboxes ??= new Sandboxes({ store: this.ctx.storage, pools: this.pools(), principal: this.#user() }));
  }

  // Calls from the Worker, which has checked that the session exists.

  prompt(text: string, options: PromptOptions): Promise<PromptResult> { return this.#inOrder(() => this.#admit(text, options)); }
  async #admit(text: string, options: PromptOptions): Promise<PromptResult> {
    if (!this.#fits(text)) return { refused: this.#size() };
    const bytes = this.ctx.storage.sql.databaseSize;
    if (bytes > this.limits.maxBytes) return { refused: FULL };
    // Asked before anything is written, so that a late prompt cannot bring a deleted session back.
    if (this.#erasing || this.#timeUp || (await this.#directory().allowance(this.#id())) <= 0) return { refused: NO_TIME };
    await this.#open(options.instructions);
    await this.#jobs.ensureExpiry();
    const newest = await this.#newestEntry(); // read first: a quick run is over before anyone could watch it
    const receipt = await this.harness.submit(text, { operationId: options.operationId, whenBusy: options.steer ? "steer" : "followUp",
      ...(options.blocks ? { entry: { kind: PROMPT_ENTRY, data: { prompt: options.blocks } as never } } : {}) });
    this.#follow(newest);
    return { operationId: receipt.operationId, ...(bytes > this.limits.warnBytes ? { warning: "This session is large. Start a new one soon." } : {}) };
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

  // Calls from an ACP connection. It checked that the session exists before it subscribed.

  /** Tell this client everything from now on, after the whole history if it wants that. `false` if it is gone. */
  async subscribe(client: string, replay: boolean): Promise<boolean> {
    if (this.#erasing) return false;
    await this.#open();
    await this.#jobs.ensureExpiry(DIRECTORY_LIMITS.unusedMs);
    return this.#subscribers.add(client, replay ? 0 : await this.#newestEntry(), replay);
  }
  unsubscribe(client: string) { this.#subscribers.remove(client); }

  /**
   * Returns when the prompt is in the conversation, which may be only after the current round of work. Can be repeated with
   * the same key at any time, also after a restart: Pi keeps the key as long as the conversation.
   */
  async insert(text: string, options: { key: string; title: string; blocks?: ContentBlock[] }): Promise<Insertion> {
    const operationId = `acp:${options.key}`;
    if (this.#erasing) return { refused: NO_TIME };
    if (!this.#fits(text)) return { refused: this.#size() };
    const refused = await this.#inOrder(async () => {
      await this.#open();
      if (await this.#submission(operationId)) return undefined;
      if (!this.ctx.storage.kv.get("begun")) {
        const info = await this.#directory().begin(this.#id(), options.title);
        if (!info) return { refused: NO_TIME };
        this.ctx.storage.kv.put("begun", true);
        await this.tell([{ sessionUpdate: "session_info_update", title: info.title, updatedAt: new Date(info.updatedAt).toISOString() }]);
      }
      const result = await this.#admit(text, { operationId, steer: true, ...(options.blocks ? { blocks: options.blocks } : {}) });
      return "refused" in result ? result : undefined;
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

  /** Stop the work and drop the prompts that came before this and still wait. */
  cancel(): Promise<void> { return this.#inOrder(async () => { await this.lifecycle.start(); if (this.#following) await this.abort(); }); }

  /** Stop the work, and tell this client nothing after its end. */
  async close(client: string): Promise<void> {
    await this.cancel();
    await this.#following;
    await withDeadline(this.limits.abortMs, undefined, "last updates", () => this.#subscribers.settled()).catch((error) => console.error("close", error));
    this.unsubscribe(client);
  }

  /** Something that is not part of the conversation. */
  async tell(updates: SessionUpdate[]): Promise<void> {
    await Promise.all(this.#subscribers.names.map((name) => this.env.CONNECTION.getByName(name).deliver(this.#id(), updates).catch((error) => { console.error("tell", error); })));
  }

  /** Newest entries before `before`, in reading order. */
  async entries(before?: number): Promise<{ entries: Entry[]; busy: boolean; before?: number }> {
    await this.#open();
    const page = await this.harness.session().entries(before === undefined ? {} : { maxEntryId: (before - 1) as never }, 50);
    const records = [...page.items].reverse(), first = Number(records[0]?.id ?? 0);
    return { entries: entriesOf(records), busy: await this.harness.session().busy(), ...(page.items.length === 50 && first > 1 ? { before: first } : {}) };
  }

  async abort() { await this.#open(); await this.harness.abort(); }

  /**
   * Stop everything and delete all data. Can be repeated after a crash at any point; the directory does that. A step
   * that fails does not prevent the deletion: machines remove sandboxes nobody uses by themselves.
   */
  async erase(): Promise<void> {
    if (this.#erased) return;
    this.#erasing = true;
    const step = (what: string, work: () => Promise<unknown>) => withDeadline(this.limits.abortMs, undefined, what, work).catch((error) => console.error(`erase: ${what}`, error));
    await step("abort", () => this.abort());
    await step("follow", async () => this.#following);
    await step("clients", async () => {
      await this.#subscribers.settled();
      await Promise.all(this.#subscribers.names.map((name) => this.env.CONNECTION.getByName(name).ended(this.#id())));
    });
    await step("sandboxes", async () => { const left = await this.sandboxes.destroyAll(); if (left.length) console.error("erase: sandboxes left to their machine", left.length); });
    for (const socket of this.ctx.getWebSockets()) socket.close(1000, "deleted");
    await step("alarms", () => this.lifecycle.disableAlarms());
    await step("dispose", () => this.lifecycle.dispose());
    await this.ctx.storage.deleteAll();
    this.#erased = true;
  }

  /** Event stream. The socket hibernates, so an idle client costs nothing. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    if (this.#erasing) return new Response("Deleted", { status: 404 });
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Accompany the current run: limit its time, send events, and report its use at the end. Continues after a restart. */
  #follow(newest?: number) {
    if (this.#following || this.#erasing) return;
    this.#becomes({ state: "running" });
    this.#following = this.#run(newest).catch((error) => console.error("follow", error)).finally(() => {
      this.#following = undefined;
      if (this.#state.update.state === "running") this.#becomes({ state: "idle", stopReason: "error", error: { code: -32603, message: "The session lost track of its work" } });
      if (this.#erasing) return;
      // A prompt that arrived while the last run was being reported.
      void this.harness.pending().then((p) => { if (p.length) this.#follow(); }, () => {});
    });
  }
  #becomes(update: StateUpdate) { this.#state = { version: this.#state.version + 1, update }; this.#changed(); }
  #changed() { this.#change.resolve(); this.#change = Promise.withResolvers<void>(); this.#subscribers.wake(); }
  async #run(newest?: number) {
    const kv = this.ctx.storage.kv, since = kv.get<number>("activeSince") ?? Date.now();
    kv.put("activeSince", since);
    // What clients certainly have. After a crash they are told everything since then again.
    const from = kv.get<number>("activeFrom") ?? newest ?? await this.#newestEntry();
    kv.put("activeFrom", from);
    this.#subscribers.restore(from);
    let failure: RunFailure | undefined;
    let reason: string | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    let watch: Awaited<ReturnType<ReturnType<PiHarness["session"]>["watch"]>> | undefined;
    try {
      this.sandboxes.prepare(); // the model needs longer than the connection
      const allowance = (await this.#directory().allowance(this.#id())) - (Date.now() - since);
      timer = setTimeout(() => { reason = "active_time"; this.#timeUp = true; void this.harness.abort().catch(() => {}); }, Math.max(0, allowance));
      watch = await this.harness.session().watch();
      const see = (view: ConversationView) => { this.#view = view; this.#changed(); for (const event of feed.next(view)) this.#send(event); };
      const feed = new EventFeed(newest ?? Number(watch.value.entries.at(-1)?.id ?? 0));
      see(watch.value);
      watch.start(async (call) => { if (call.kind === "value") see(call.value); });
      for (let next; (next = (await this.harness.pending())[0]); ) {
        const result = await this.harness.wait(next.operationId);
        if (result.status !== "done") reason ??= result.reason;
      }
      const live = await (await this.harness.pi()).snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
      failure = live?.runFailure;
      if (failure) reason ??= failure.reason;
      see(watch.value);
    } finally {
      clearTimeout(timer);
      this.sandboxes.release();
      await watch?.stop();
    }
    await this.#directory().used(this.#id(), Date.now() - since, this.ctx.storage.sql.databaseSize);
    kv.delete("activeSince"); kv.delete("activeFrom");
    this.#becomes({ state: "idle", ...stopOf(failure, this.#timeUp, this.#view) } as StateUpdate);
    this.#timeUp = false; // from here on the directory refuses, until there is time again
    this.#send({ type: "idle", ...(reason === undefined ? {} : { reason }) });
  }
  async #newestEntry() { return Number((await this.harness.session().entries({}, 1)).items[0]?.id ?? 0); }
  #send(event: SessionEvent) { const text = JSON.stringify(event); for (const socket of this.ctx.getWebSockets()) try { socket.send(text); } catch { /* it is closing */ } }

  async #registry() {
    const registry = createRegistry();
    const codemode = createCodemodeExtension({ models: false, maxOutputTokens: this.limits.scriptOutputTokens,
      sandbox: new RemoteCodemodeSandbox({ remote: () => this.env.SCRIPT.getByName(this.ctx.id.name!) }) });
    const tool = codemode.tools![0]!;
    registry.install({
      name: "skymote",
      sections: [{ key: "role", tag: false, render: () => ROLE }],
      hooks: [hook(ToolTask, {
        beforeTool: (call) => call.name === tool.name && !call.parent
          ? { arguments: { ...call.arguments, code: limitScript(String(call.arguments["code"]), { timeoutMs: this.limits.scriptMs, outputTokens: this.limits.scriptOutputTokens }) } } : undefined,
        afterTool: async (call, _result, api) => { if (call.name === tool.name && !call.parent) await this.sandboxes.endScript(String(api.taskId)); return undefined; },
      })],
    });
    registry.install(sandboxExtension(this.sandboxes, (name, signal) => this.#skillFiles(name, signal)));
    registry.install(codemode);
    await this.#installSkills(registry);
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

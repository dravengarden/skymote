import type { Provider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type Usage } from "@earendil-works/pi-ai";
import { withDeadline } from "@skymote/sandbox";
import type { Price, Reservation } from "./budget.ts";

/** The longest answer, thinking included. It bounds what one request can cost. */
export const MAX_OUTPUT_TOKENS = 32_000;
const LEDGER_MS = 10_000;

export interface Ledger { reserve(micros: number): Promise<Reservation>; settle(hour: number, reserved: number, actual: number): Promise<unknown> }

export const costOf = (price: Price, usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">) =>
  Math.ceil(usage.input * price.input + usage.cacheWrite * (price.cacheWrite ?? price.input) + usage.cacheRead * price.cached + usage.output * price.output);
/** The most a request can cost. Text has fewer tokens than half its bytes; only unusual text such as random data has more. */
export const mostOf = (price: Price, context: unknown) =>
  Math.ceil(new TextEncoder().encode(JSON.stringify(context)).length / 2 * Math.max(price.input, price.cacheWrite ?? 0) + MAX_OUTPUT_TOKENS * price.output);

/** What a finished request cost. `undefined` if nobody knows, for example after a lost connection. */
export function finalCost(price: Price, message: AssistantMessage): number | undefined {
  if (message.usage.totalTokens > 0) return costOf(price, message.usage);
  const status = message.diagnostics?.map((d) => (d.details as { status?: unknown } | undefined)?.status).find((s) => typeof s === "number") as number | undefined;
  return status !== undefined && status >= 400 && status < 500 ? 0 : undefined; // the request was rejected
}

/** A provider that sends a request only after its highest cost was reserved. Ways to spend that are not metered are removed. */
export function metered(provider: Provider, price: () => Price, ledger: Ledger): Provider {
  const { generateImages: _i, classify: _c, fetchDeferred: _f, cancelDeferred: _d, imageApis: _ia, classifierApis: _ca, ...rest } = provider;
  type Request = { maxTokens?: number | undefined; signal?: AbortSignal | undefined };
  const limit = <O extends Request>(options: O | undefined) => ({ ...options, maxTokens: Math.min(options?.maxTokens ?? MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS) }) as O & { maxTokens: number };
  const send = (model: { api: string; provider: string; id: string }, context: unknown, signal: AbortSignal | undefined, start: () => AssistantMessageEventStream) => {
    const out = createAssistantMessageEventStream();
    const fail = (text: string) => {
      const reason = signal?.aborted ? "aborted" as const : "error" as const;
      const error: AssistantMessage = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: reason, errorMessage: text, timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      out.push({ type: "error", reason, error }); out.end(error);
    };
    void (async () => {
      let most: number, hour: number;
      try {
        most = mostOf(price(), context);
        let asked: Promise<Reservation> | undefined;
        const reservation = await withDeadline(LEDGER_MS, signal, "The budget", () => (asked = ledger.reserve(most))).catch((error) => {
          // Nothing will be sent, so what is reserved after all is given back. Otherwise a host's session would lose it for ever.
          void asked?.then((late) => "refused" in late ? undefined : ledger.settle(late.hour, most, 0)).catch((e) => console.error("a reservation without a request stays", e));
          throw error;
        });
        if ("refused" in reservation) return fail(reservation.refused); // "Out of budget" is not retried by Pi
        hour = reservation.hour;
      } catch (error) { return fail(`Connection error while checking the budget: ${error instanceof Error ? error.message : error}`); } // retried
      const settle = async (actual: number | undefined) => {
        if (actual !== undefined) await withDeadline(LEDGER_MS, undefined, "The budget", () => ledger.settle(hour, most, actual)).catch((error) => console.error("a model request stays at its highest cost", error));
      };
      if (signal?.aborted) { await settle(0); return fail("Request was aborted."); }
      try {
        for await (const event of start()) {
          if (event.type === "done") await settle(finalCost(price(), event.message));
          else if (event.type === "error") await settle(finalCost(price(), event.error));
          out.push(event);
          if (event.type === "done" || event.type === "error") return;
        }
        fail("The model stream ended early");
      } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
    })();
    return out;
  };
  return {
    ...rest,
    stream: (model, context, options) => { const o = limit(options as Request); return send(model, context, o.signal, () => provider.stream(model, context, o as typeof options)); },
    streamSimple: (model, context, options) => { const o = limit(options); return send(model, context, o.signal, () => provider.streamSimple(model, context, o)); },
  };
}

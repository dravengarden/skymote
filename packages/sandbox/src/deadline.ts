/**
 * Run `work` for at most `ms`. It ends at the deadline even if `work` ignores its signal. The timer is always cleared:
 * a pending timer keeps a Durable Object awake and billed.
 */
export async function withDeadline<T>(ms: number, parent: AbortSignal | undefined, what: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  parent?.throwIfAborted();
  const own = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const ended = new Promise<never>((_, reject) => {
    const end = (error: unknown) => { reject(error); own.abort(error); };
    timer = setTimeout(() => end(new Error(`${what} did not answer within ${Math.round(ms / 1000)} s`)), ms);
    onAbort = () => end(parent!.reason);
    parent?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work(own.signal), ended]);
  } finally {
    clearTimeout(timer);
    if (onAbort) parent?.removeEventListener("abort", onAbort);
  }
}

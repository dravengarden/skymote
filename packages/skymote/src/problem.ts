/** How the command can end. Programs rely on these numbers. */
export const EXIT = { ok: 0, failed: 1, usage: 2, confirm: 3, access: 4, working: 5 } as const;

/** A failure with a name that programs can rely on, and what to do about it. */
export class Problem extends Error {
  readonly code: string; readonly exit: number; readonly hint: string | undefined; readonly data: object;
  constructor(code: string, message: string, { exit = EXIT.failed, hint, data = {} }: { exit?: number; hint?: string; data?: object } = {}) {
    super(message); this.code = code; this.exit = exit; this.hint = hint; this.data = data;
  }
}

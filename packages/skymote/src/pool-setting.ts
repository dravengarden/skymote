/** What Cloudflare calls its sizes: processors, GiB of memory, GB of disk. */
export const SIZES = { lite: ["1/16", 0.25, 2], basic: ["1/4", 1, 4], "standard-1": ["1/2", 4, 8], "standard-2": ["1", 6, 12], "standard-3": ["2", 8, 16], "standard-4": ["4", 12, 20] } as const;
export type Size = keyof typeof SIZES;
/** One place for sandboxes, as the variable `SANDBOXES` has it. The first one is the default. */
export type PoolSetting = { readonly name: string; readonly about?: string; readonly max?: number } & ({ readonly runner: true } | { readonly container: Size; readonly downloads: boolean });

/** The names of a runner's two bindings: the machine through Workers VPC, and the identity it accepts. */
export const bindingsOf = (name: string) => { const own = `RUNNER_${name.toUpperCase().replaceAll("-", "_")}`; return { service: own, token: `${own}_TOKEN` }; };

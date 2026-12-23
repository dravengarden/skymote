import { CODEMODE_OPTIONS_PREFIX, parseCodemodeSource } from "@earendil-works/pi-codemode/source";

export type ScriptLimits = { readonly timeoutMs: number; readonly outputTokens: number };

/**
 * A script's first line may set its own limits, and Pi treats the host's only as defaults. Rewrite the line so that
 * missing values are ours and larger ones are reduced. A script Pi would refuse is returned as it is; Pi says why.
 */
export function limitScript(code: string, limits: ScriptLimits): string {
  let parsed;
  try { parsed = parseCodemodeSource(code); } catch { return code; }
  const options = {
    max_output_tokens: Math.min(parsed.options.maxOutputTokens ?? limits.outputTokens, limits.outputTokens),
    timeout_ms: Math.min(parsed.options.timeoutMs ?? limits.timeoutMs, limits.timeoutMs),
  };
  const hadLine = code.trimStart().startsWith(CODEMODE_OPTIONS_PREFIX);
  return `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify(options)}${hadLine ? "" : "\n"}${parsed.code}`;
}

// What an agent run cost, worked out per harness.
//
// A harness that reports its own cost (Claude Code's `total_cost_usd`) is taken at its word. One that
// doesn't (Antigravity bills against a quota, so it reports tokens but no dollars) is priced from its
// tokens with the provider's `pricing` table in config (`harness.providers.<provider>.pricing`): USD per
// million tokens, keyed by model-name prefix, longest match wins, "*" as the fallback. Every figure is an
// API-equivalent price, so runs on different harnesses add up into one budget.

/** @typedef {{ input: number; output: number; cacheRead?: number; cacheWrite?: number }} Rates */
/** @typedef {{ inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }} Usage */
/** @typedef {"reported" | "estimated" | "unpriced"} CostSource */

/** The rates for `model` on a provider block, or null when it has none. */
export function ratesFor(providerConfig, model) {
  const table = providerConfig?.pricing ?? {};
  const name = String(model ?? "").toLowerCase();
  const key = Object.keys(table)
    .filter((k) => k !== "*" && name.startsWith(k.toLowerCase()))
    .sort((a, b) => b.length - a.length)[0];
  return table[key ?? "*"] ?? null;
}

/**
 * The cost of one run. `reported` is what the harness said it cost (0 or undefined: it said nothing).
 * @returns {{ costUsd: number; costSource: CostSource }}
 */
export function runCost(providerConfig, model, usage, reported) {
  if (Number(reported) > 0) return { costUsd: Number(reported), costSource: "reported" };
  const u = usage ?? {};
  const tokens = (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  if (!tokens) return { costUsd: 0, costSource: "reported" };
  const r = ratesFor(providerConfig, model);
  if (!r) return { costUsd: 0, costSource: "unpriced" };
  // Gemini-style usage counts cached tokens inside the prompt tokens; Claude's keeps them apart
  const cacheRead = u.cacheReadTokens ?? 0;
  const input = providerConfig?.inputIncludesCache ? Math.max(0, (u.inputTokens ?? 0) - cacheRead) : (u.inputTokens ?? 0);
  const usd =
    (input * r.input +
      (u.outputTokens ?? 0) * r.output +
      cacheRead * (r.cacheRead ?? r.input) +
      (u.cacheWriteTokens ?? 0) * (r.cacheWrite ?? r.input)) /
    1e6;
  return { costUsd: Number(usd.toFixed(6)), costSource: "estimated" };
}

// Per-harness run cost (lib/pricing.js) and the cost-by-harness breakdown (lib/report.js).
// Run with: bun test ./test/pricing.test.js
import { expect, test } from "bun:test";

import { defaults } from "../lib/config";
import { ratesFor, runCost } from "../lib/pricing";
import { costBreakdown } from "../lib/report";

const agy = defaults.harness.providers.agy;
const claude = defaults.harness.providers.claude;
const usage = (i, o, cr = 0) => ({ inputTokens: i, outputTokens: o, cacheReadTokens: cr, cacheWriteTokens: 0 });

test("a cost the harness reports is used as it is", () => {
  expect(runCost(claude, "sonnet", usage(1000, 100), 0.42)).toEqual({ costUsd: 0.42, costSource: "reported" });
});

test("Antigravity runs are priced from their tokens by model, cache reads taken out of input", () => {
  expect(ratesFor(agy, "gemini-4-hydrogen-medium")).toMatchObject({ input: 1.5, output: 7.5 });
  expect(ratesFor(agy, "something-new")).toBe(agy.pricing["*"]);
  // 1M prompt tokens of which 400k cached, 100k out, on hydrogen
  const c = runCost(agy, "gemini-4-hydrogen-medium", usage(1_000_000, 100_000, 400_000), undefined);
  expect(c.costSource).toBe("estimated");
  expect(c.costUsd).toBeCloseTo(0.6 * 1.5 + 0.1 * 7.5 + 0.4 * 0.075, 6);
});

test("a run with tokens and no price is flagged unpriced, not silently free", () => {
  expect(runCost(claude, "sonnet", usage(1000, 100), 0)).toEqual({ costUsd: 0, costSource: "unpriced" });
  expect(runCost(claude, "sonnet", usage(0, 0), 0).costSource).toBe("reported");
});

test("the breakdown splits cost by harness and category, then by model", () => {
  const runs = [
    { agent: "worker", provider: "claude", category: "coding", model: "sonnet", costUsd: 1, costSource: "reported", ok: true },
    { agent: "sensor-ux", provider: "agy", category: "qa", model: "gemini-4-carbon-medium", costUsd: 0.5, costSource: "estimated", ok: true },
    { agent: "sensor-bugs", provider: "agy", category: "qa", model: "gemini-4-carbon-medium", costUsd: 0.25, costSource: "estimated", ok: true },
    { agent: "foreman", costUsd: 0.1, ok: true }, // logged before harnesses were recorded
  ];
  const { harnesses } = costBreakdown(runs);
  expect(harnesses.map((h) => [h.key, h.cost, h.estimated])).toEqual([
    ["claude/coding", 1.1, 0],
    ["agy/qa", 0.75, 0.75],
  ]);
  expect(harnesses[1].models).toMatchObject([{ model: "gemini-4-carbon-medium", runs: 2 }]);
});

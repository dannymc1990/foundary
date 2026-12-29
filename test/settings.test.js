// The human-interjection hold (lib/queue.js interjections) and settings validation (lib/config.js).
// Run with: bun test ./test/settings.test.js
import { expect, test } from "bun:test";

import { baseConfig, coerceSetting, defaults, SETTINGS } from "../lib/config";
import { interjections } from "../lib/queue";

const cfg = (max) => ({ queue: { maxInterjections: max } });
const T = (status) => ({ id: `t-${Math.random().toString(36).slice(2, 7)}`, status });
const tickets = (spec) => Object.entries(spec).flatMap(([s, n]) => Array.from({ length: n }, () => T(s)));

test("the loop holds once review, blocked and failed tickets reach the limit", () => {
  const all = tickets({ review: 6, blocked: 3, failed: 1, open: 5, claimed: 2, verify: 4 });
  expect(interjections(cfg(10), all)).toMatchObject({ n: 10, max: 10, holding: true, by: { review: 6, blocked: 3, failed: 1 } });
  expect(interjections(cfg(11), all).holding).toBe(false);
});

test("a limit of 0 never holds", () => {
  expect(interjections(cfg(0), tickets({ review: 50 })).holding).toBe(false);
});

test("the default limit is 10", () => {
  expect(defaults.queue.maxInterjections).toBe(10);
});

test("every setting has an in-code default", () => {
  for (const s of SETTINGS) {
    const v = s.key.split(".").reduce((o, k) => o?.[k], defaults);
    expect(v === undefined ? `${s.key} missing` : "ok").toBe("ok");
  }
});

test("settings are checked and converted", () => {
  const spec = (key) => SETTINGS.find((s) => s.key === key);
  expect(coerceSetting(spec("queue.maxInterjections"), "12")).toBe(12);
  expect(() => coerceSetting(spec("queue.maxInterjections"), "1.5")).toThrow("whole number");
  expect(() => coerceSetting(spec("workers"), "0")).toThrow("at least 1");
  expect(() => coerceSetting(spec("workers"), "")).toThrow("enter a number");
  expect(coerceSetting(spec("budget.dailyUsd"), "")).toBeNull();
  expect(coerceSetting(spec("budget.dailyUsd"), "12.5")).toBe(12.5);
  expect(() => coerceSetting(spec("mergeMode"), "yolo")).toThrow("one of review, auto");
  expect(coerceSetting(spec("pushRemote"), " origin ")).toBe("origin");
  expect(() => coerceSetting(spec("gate.strictScope"), "yes")).toThrow();
});

test("extra worker commands become allowed tool rules, deduped", () => {
  const list = SETTINGS.find((s) => s.key === "harness.allowWorker");
  expect(coerceSetting(list, [" git  rebase ", "Bash(git rebase:*)", "WebFetch", "git push:*", "mcp__blender__look"])).toEqual([
    "Bash(git rebase:*)",
    "WebFetch",
    "Bash(git push:*)",
    "mcp__blender__look",
  ]);
  expect(() => coerceSetting(list, ["  "])).toThrow("not a command");
  expect(() => coerceSetting(list, "git rebase")).toThrow("a list");
});

test("harnesses need a name and an exe, quotes from Copy as path stripped, names unique", () => {
  const spec = SETTINGS.find((s) => s.key === "harness.harnesses");
  expect(coerceSetting(spec, [{ name: " Antigravity ", exe: '"C:\\Tools\\agy.exe"' }])).toEqual([{ name: "Antigravity", exe: "C:\\Tools\\agy.exe" }]);
  expect(() => coerceSetting(spec, [{ name: "A", exe: "" }])).toThrow("a name and an exe");
  expect(() => coerceSetting(spec, [{ name: "A", exe: "a" }, { name: "a", exe: "b" }])).toThrow("twice");
  expect(() => coerceSetting(spec, [])).toThrow("at least one");
});

test("an assignment names a harness with its args; an agent's own may be left to its category", () => {
  const coding = SETTINGS.find((s) => s.key === "harness.assign.coding");
  const ux = SETTINGS.find((s) => s.key === "harness.assign.sensor-ux");
  expect(coerceSetting(coding, { harness: "Claude", args: "  --model  opus " })).toEqual({ harness: "Claude", args: "--model opus" });
  expect(() => coerceSetting(coding, { harness: "", args: "" })).toThrow("pick a harness");
  expect(() => coerceSetting(coding, null)).toThrow("pick a harness");
  expect(coerceSetting(ux, null)).toBeNull();
  expect(coerceSetting(ux, { harness: "", args: "--model x" })).toBeNull();
});

test("[spec] a test command init wrote as the old default gets the new one; a command of your own stays", () => {
  expect(baseConfig({ tests: { cmd: "bun test {files}", fullCmd: "bun test" } }).tests).toMatchObject({ cmd: defaults.tests.cmd, fullCmd: defaults.tests.fullCmd });
  expect(baseConfig({ tests: { cmd: "bun test --bail {files}" } }).tests.cmd).toBe("bun test --bail {files}");
});

// Check thoroughness (lib/grading.js): lax drops nitpicks and never fails merged work over them.
// Run with: bun test ./test/grading.test.js
import { expect, test } from "bun:test";

import { coerceSetting, defaults, SETTINGS } from "../lib/config";
import { gradeRound, gradingPrompt, strictnessOf } from "../lib/grading";

const out = {
  tickets: [
    { title: "crash on load", severity: "crash" },
    { title: "XSS in chat", severity: "Security" },
    { title: "rename a variable", severity: "minor" },
    { title: "no severity given" },
  ],
  verified: [
    { id: "t-1", survived: true },
    { id: "t-2", survived: false, severity: "performance", note: "fps halved" },
    { id: "t-3", survived: false, severity: "minor", note: "could be tidier" },
    { id: "t-4", survived: false, note: "ungraded" },
  ],
};

test("lax files only crash, visual, performance and security findings", () => {
  const g = gradeRound(out, "lax");
  expect(g.drafts.map((d) => d.title)).toEqual(["crash on load", "XSS in chat"]);
  expect(g.dropped.map((d) => d.title)).toEqual(["rename a variable", "no severity given"]);
});

test("lax passes merged work whose only problem is minor or ungraded", () => {
  const s = Object.fromEntries(gradeRound(out, "lax").verified.map((v) => [v.id, v.survived]));
  expect(s).toEqual({ "t-1": true, "t-2": false, "t-3": true, "t-4": true });
});

test("standard keeps everything as reported", () => {
  const g = gradeRound(out, "standard");
  expect(g.drafts).toHaveLength(4);
  expect(g.verified.filter((v) => !v.survived)).toHaveLength(3);
});

test("the setting defaults to standard, accepts lax and tells the sensors", () => {
  expect(strictnessOf(defaults)).toBe("standard");
  expect(strictnessOf({ checks: { strictness: "lax" } })).toBe("lax");
  const spec = SETTINGS.find((s) => s.key === "checks.strictness");
  expect(coerceSetting(spec, "lax")).toBe("lax");
  expect(() => coerceSetting(spec, "paranoid")).toThrow();
  expect(gradingPrompt("lax")).toContain("LAX");
  expect(gradingPrompt("standard")).not.toContain("LAX");
});

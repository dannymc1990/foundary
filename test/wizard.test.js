// `bun foundary init`: the questions, how answers become typed values, and the file they end up in.
// Run with: bun test ./test/wizard.test.js
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaults } from "../lib/config";
import { git } from "../lib/git";
import { openTerminal } from "../lib/menu";
import { formatValue, getPath, parseValue, PROPERTIES, renderConfig, renderTypes } from "../lib/properties";
import { askProperties, initialValues, LITE } from "../lib/wizard";

const spec = (key) => PROPERTIES.find((s) => s.key === key);
const ALL = [...LITE, ...PROPERTIES.map((s) => s.key).filter((k) => !LITE.includes(k))];
const values = () => ({ ...structuredClone(defaults), linter: "biome" });

/** Answer `keys` with these key presses; more than one per question may be typed ahead. */
async function ask(keys, typed) {
  const stdin = Object.assign(new EventEmitter(), { setRawMode() {}, resume() {}, pause() {} });
  const term = openTerminal(stdin, { columns: 60, write() {} });
  const done = askProperties(term, values(), keys);
  for (const t of typed) stdin.emit("data", t);
  const r = await done;
  term.close();
  return r;
}

async function load(text) {
  const dir = mkdtempSync(join(tmpdir(), "foundary-config-"));
  try {
    writeFileSync(join(dir, "c.mjs"), text);
    return (await import(join(dir, "c.mjs"))).default;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("[spec] every property of the config has a question, and every question a default", () => {
  const asked = new Set(PROPERTIES.map((s) => s.key));
  const unasked = [];
  const walk = (o, path) => {
    for (const [k, v] of Object.entries(o)) {
      const key = [...path, k].join(".");
      if (asked.has(key)) continue;
      if (v && typeof v === "object" && !Array.isArray(v)) walk(v, [...path, k]);
      else unasked.push(key);
    }
  };
  walk(defaults, []);
  expect(unasked).toEqual([]);
  expect(PROPERTIES.filter((s) => getPath(defaults, s.key) === undefined).map((s) => s.key)).toEqual([]);
});

test("[spec] every default survives being shown and accepted, with its type", () => {
  for (const s of PROPERTIES) {
    const v = getPath(values(), s.key);
    expect({ key: s.key, v: parseValue(s, formatValue(s, v)) }).toEqual({ key: s.key, v });
  }
});

test("[spec] Enter all the way through writes the defaults", async () => {
  const out = await ask(ALL, ALL.map(() => "\r"));
  expect(out).toEqual(values());
  expect(await load(renderConfig(out))).toEqual(values());
});

test("[spec] typed answers become real numbers, booleans, null, lists and objects", () => {
  const v = (key, text) => parseValue(spec(key), text);
  expect(v("workers", "4")).toBe(4);
  expect(v("budget.dailyUsd", "none")).toBeNull();
  expect(v("budget.dailyUsd", "12.5")).toBe(12.5);
  expect(v("ui.lan", "true")).toBe(true);
  expect(v("tests.globs", "**/*.{test,spec}.ts, e2e/**")).toEqual(["**/*.{test,spec}.ts", "e2e/**"]);
  expect(v("harness.allowWorker", "git rebase")).toEqual(["Bash(git rebase:*)"]);
  expect(v("standards.fileFix", "off")).toBe("");
  expect(v("harness.assign.foreman", "claude --model opus")).toEqual({ harness: "Claude", args: "--model opus" });
  expect(v("harness.harnesses", "C=C:\\bin\\claude.exe, A=agy")).toEqual([{ name: "C", exe: "C:\\bin\\claude.exe" }, { name: "A", exe: "agy" }]);
  expect(v("snapshot.steps", '[{"name":"t","cmd":"bun test"}]')).toEqual([{ name: "t", cmd: "bun test" }]);
});

test("[spec] answers of the wrong type or out of range are refused", () => {
  const bad = (key, text) => expect(() => parseValue(spec(key), text));
  bad("workers", "two").toThrow("a number");
  bad("workers", "1.5").toThrow("whole number");
  bad("workers", "99").toThrow("at most 8");
  bad("queue.dedupeThreshold", "2").toThrow("at most 1");
  bad("mainBranch", "my branch").toThrow("branch name");
  bad("gate.forbiddenPatterns", "(").toThrow();
  bad("snapshot.steps", '[{"name":"t"}]').toThrow("cmd must be a string");
  bad("harness.providers.agy.pricing", '{"x":{"input":"3","output":1}}').toThrow("input must be a number");
  bad("harness.assign.coding", "Gemini").toThrow("Claude");
  bad("harness.assign.qa", "Claude").toThrow("cannot run on the same harness");
  bad("harness.harnesses", "Claude=claude").toThrow("two kinds");
});

test("[spec] a refused answer is asked again; Tab edits the default; Shift+Tab goes back", async () => {
  expect((await ask(["workers"], ["x", "\r", "\x15", "3", "\r"])).workers).toBe(3);
  expect((await ask(["tests.cmd"], ["\t", " --bail", "\r"])).tests.cmd).toBe(`${defaults.tests.cmd} --bail`);
  expect((await ask(["mainBranch"], ["\t", "\x1b[D", "\x7f", "y", "\r"])).mainBranch).toBe("mayn");
  const back = await ask(["workers", "pollMs"], ["3\r", "\x1b[Z", "5\r", "\r"]);
  expect([back.workers, back.pollMs]).toEqual([5, defaults.pollMs]);
});

test("[spec] menus start on the default, arrows wrap, and give real booleans", async () => {
  expect((await ask(["linter"], ["\x1b[B", "\r"])).linter).toBe("eslint");
  expect((await ask(["linter"], ["\x1b[A\r"])).linter).toBe("none");
  expect((await ask(["ui.auto", "ui.lan"], ["\x1b[B\r", "\r"])).ui).toMatchObject({ auto: false, lan: false });
});

test("[spec] Esc and Ctrl-C cancel; Ctrl-D keeps the rest but stops where a default no longer works", async () => {
  expect(await ask(ALL, ["App\r", "\x1b"])).toBeNull();
  expect(await ask(ALL, ["\x03"])).toBeNull();
  const rest = await ask(ALL, ["App\r", "\x04"]);
  expect(rest).toEqual({ ...values(), ui: { ...defaults.ui, appName: "App" } });
  const keys = ["harness.harnesses", ...ALL.filter((k) => k.startsWith("harness.assign."))];
  const renamed = await ask(keys, ["CC=claude, AG=agy\r", "\x04", "CC\r", "\x04", "AG\r", "\x04", "AG\r", "\x04"]);
  expect(renamed.harness.assign).toMatchObject({ coding: { harness: "CC" }, visual: { harness: "AG" }, qa: { harness: "AG" } });
});

test("[spec] the defaults fit the repo: its name, main branch, linter and typecheck", () => {
  const dir = mkdtempSync(join(tmpdir(), "foundary-repo-"));
  try {
    git(["init", "-q", "-b", "trunk"], dir);
    writeFileSync(join(dir, "package.json"), '{"name":"shop","devDependencies":{"eslint":"10"}}');
    const v = initialValues(dir, git, "biome");
    expect([v.ui.appName, v.mainBranch, v.linter, v.gate.typecheck]).toEqual(["shop", "trunk", "eslint", null]);
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    const w = initialValues(dir, git, "biome");
    expect([w.linter, w.gate.typecheck]).toEqual(["biome", defaults.gate.typecheck]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The defaults for a repo with these files: { path: text }. */
function valuesFor(files) {
  const dir = mkdtempSync(join(tmpdir(), "foundary-repo-"));
  try {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    return initialValues(dir, git, "biome");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("[spec] init uses the repo's test runner: its test script, then a config file, then a dependency", () => {
  const cmd = (files) => valuesFor(files).tests.fullCmd;
  const both = '"devDependencies":{"vitest":"4","jest":"30"}';
  expect(cmd({ "package.json": `{"scripts":{"test":"jest --ci"},${both}}` })).toContain("jest");
  expect(cmd({ "package.json": `{${both}}`, "jest.config.js": "" })).toContain("jest");
  expect(cmd({ "package.json": '{"devDependencies":{"vitest":"4"}}' })).toContain("vitest run");
  expect(cmd({ "package.json": `{"scripts":{"test":"bun test"},${both}}` })).toBe(defaults.tests.fullCmd);
  expect(valuesFor({ "vitest.config.ts": "" }).tests.fullSuiteTriggers).toContain("vitest.config.ts");
});

test("[spec] init uses the standards and roadmap a repo has, and workers may not edit them", () => {
  const v = valuesFor({ "CONTRIBUTING.md": "# Contributing\n\n## Code style\n", "ROADMAP.md": "# Roadmap\n" });
  expect([v.standards.doc, v.roadmap.file]).toEqual(["CONTRIBUTING.md", "ROADMAP.md"]);
  expect(v.gate.protectedPaths).toEqual([...defaults.gate.protectedPaths, "CONTRIBUTING.md", "ROADMAP.md"]);
  const named = valuesFor({ "AGENTS.md": "## Conventions\n", "docs/STYLE_GUIDE.md": "", "docs/roadmap.md": "" });
  expect([named.standards.doc, named.roadmap.file]).toEqual(["docs/STYLE_GUIDE.md", "docs/roadmap.md"]);
  const none = valuesFor({ "CLAUDE.md": "# Commands\n" });
  expect([none.standards.doc, none.roadmap.file]).toEqual([defaults.standards.doc, null]);
});

test("index.d.ts is up to date (bun run types)", () => {
  expect(readFileSync(join(import.meta.dir, "..", "index.d.ts"), "utf8").replaceAll("\r\n", "\n")).toBe(renderTypes());
});

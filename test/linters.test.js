// Choosing a linter: the menu, detection, and what the choice does to the config. Run with: bun test ./test/linters.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { baseConfig, defaults } from "../lib/config";
import { failureReasons } from "../lib/gate";
import { detectLinter, LINTERS, linterSetup, writeLinter } from "../lib/linters";
import { renderConfig } from "../lib/properties";

const TEMPLATES = join(import.meta.dir, "..", "templates");
let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "foundary-lint-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const put = (f, text = "") => {
  mkdirSync(join(dir, f, ".."), { recursive: true });
  writeFileSync(join(dir, f), text);
};

test("[spec] the linter a repo already uses is found: a config file first, then a dependency", () => {
  expect(detectLinter(dir)).toBeNull();
  put("package.json", JSON.stringify({ devDependencies: { oxlint: "1" } }));
  expect(detectLinter(dir)).toBe("oxlint");
  put("eslint.config.js");
  expect(detectLinter(dir)).toBe("eslint");
});

test("[spec] the linter drives the gate, the edit hook and the snapshot; none runs no lint", () => {
  for (const name of Object.keys(LINTERS)) {
    const cfg = baseConfig({ linter: name });
    for (const cmd of [cfg.gate.lint, cfg.standards.fileFix, cfg.standards.fileCheck]) expect(cmd).toContain(` ${name} `);
    expect(cfg.standards.fileCheck).toContain("{file}");
    expect(cfg.snapshot.steps.map((s) => s.name)).toEqual(["tests", "lint", "typecheck"]);
  }
  const none = baseConfig({ linter: "none", gate: { typecheck: null } });
  expect([none.gate.lint, none.standards.fileFix, none.standards.fileCheck]).toEqual([null, null, null]);
  expect(none.snapshot.steps.map((s) => s.name)).toEqual(["tests"]);
});

test("a command set in the config wins over the linter's, and an unknown linter is refused", () => {
  expect(baseConfig({ linter: "biome", gate: { lint: "mine {files}" } }).gate.lint).toBe("mine {files}");
  expect(baseConfig({ linter: "biome", standards: { fileFix: "" } }).standards.fileFix).toBe(""); // turned off
  expect(baseConfig({ linter: "biome", gate: { lint: null } }).gate.lint).toContain("biome"); // as init writes it
  expect(() => baseConfig({ linter: "jslint" })).toThrow('unknown linter "jslint"');
});

test("[spec] changing the linter keeps the rest of foundary.config.js", () => {
  const file = join(dir, "foundary.config.js");
  const template = renderConfig({ ...defaults, linter: "none" });
  writeFileSync(file, template);
  expect(writeLinter(file, "oxlint")).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(template.replace('linter: "none"', 'linter: "oxlint"'));
  expect(writeLinter(file, "none")).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(template);
  writeFileSync(file, "export default {\n  workers: 1,\n};\n"); // a config from before the setting
  expect(writeLinter(file, "eslint")).toBe(true);
  expect(readFileSync(file, "utf8")).toBe('export default {\n  linter: "eslint",\n  workers: 1,\n};\n');
});

test("[spec] your own linter config is kept, and ESLint only gets its TypeScript plugin where that works", () => {
  expect(linterSetup(dir, "eslint", TEMPLATES)).toMatchObject({ packages: ["eslint", "@eslint/js"], note: null });
  put("node_modules/typescript/package.json", '{"version":"7.1.2"}');
  const ts7 = linterSetup(dir, "eslint", TEMPLATES);
  expect(ts7.packages).not.toContain("typescript-eslint");
  expect(ts7.note).toContain("JavaScript only");
  put("node_modules/typescript/package.json", '{"version":"6.0.1"}');
  expect(linterSetup(dir, "eslint", TEMPLATES)).toMatchObject({ packages: ["eslint", "@eslint/js", "typescript-eslint"], note: null });
  put("eslint.config.js");
  expect(linterSetup(dir, "eslint", TEMPLATES)).toMatchObject({ packages: ["eslint"], config: null });
});

test("an Oxlint config that only warns is kept, but said to block nothing", () => {
  put(".oxlintrc.json", "{}");
  expect(linterSetup(dir, "oxlint", TEMPLATES)).toMatchObject({ config: null, note: expect.stringContaining("only warns") });
  put(".oxlintrc.json", '{ "categories": { "correctness": "error" } }');
  expect(linterSetup(dir, "oxlint", TEMPLATES).note).toBeNull();
});

test("lint failures name their rule for every linter", () => {
  expect(failureReasons("lint", "::error title=lint/suspicious/noDebugger,file=a.js,line=1::x")).toEqual(["lint/suspicious/noDebugger"]);
  expect(failureReasons("lint", "::error file=bad.js,line=2,endLine=2,col=3,endColumn=12,title=eslint(no-debugger)::bad.js:2:3: x")).toEqual(["eslint(no-debugger)"]);
  expect(failureReasons("lint", "C:\\x\\bad.js\n  2:3  error  Unexpected 'debugger' statement              no-debugger\n")).toEqual(["no-debugger"]);
});

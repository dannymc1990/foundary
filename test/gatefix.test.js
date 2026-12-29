// What the gate clears by itself (lib/gate.js, lib/impact.js): the linter's safe fixes, tests that only
// timed out, and a log it may not write. Uses a throwaway repo. Run with: bun test ./test/gatefix.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaults } from "../lib/config";
import { failureReasons, runGate } from "../lib/gate";
import { git } from "../lib/git";
import { event } from "../lib/metrics";

const KEYS = ["FACTORY_ROOT", "FACTORY_STATE", "FACTORY_ROLE"];
const env = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let base;
let root;
let cfg;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "factory-gatefix-"));
  root = join(base, "repo");
  mkdirSync(root);
  process.env.FACTORY_ROOT = root;
  process.env.FACTORY_STATE = join(base, "state");
  delete process.env.FACTORY_ROLE;
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
  git(["checkout", "-qb", "work"]);
  cfg = structuredClone(defaults);
  cfg.mainBranch = "main";
  cfg.gate.lint = null;
  cfg.gate.typecheck = null;
});

afterEach(() => {
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const put = (f, text) => writeFileSync(join(root, f), text);

test("[spec] a lint failure the linter can fix doesn't fail a worker's gate; one it can't still does", async () => {
  cfg.gate.lint = "! grep -lE 'UGLY|WRONG' {files}";
  cfg.standards.fileFix = "sed -i 's/UGLY/pretty/' {file}";
  put("a.js", "// UGLY\n");
  put("b.js", "// UGLY\n");
  // without `protect` (a human's gate) files are left alone
  expect((await runGate(cfg, root)).ok).toBe(false);
  expect(readFileSync(join(root, "a.js"), "utf8")).toContain("UGLY");
  const g = await runGate(cfg, root, { protect: true });
  expect(g.ok).toBe(true);
  expect(readFileSync(join(root, "a.js"), "utf8") + readFileSync(join(root, "b.js"), "utf8")).not.toContain("UGLY");
  put("a.js", "// WRONG\n");
  expect((await runGate(cfg, root, { protect: true })).failures.map((f) => f.check)).toEqual(["lint"]);
}, 30_000);

/** Stands in for the test runner: prints `first` and fails once, then does `then`. */
const runner = (first, then) => {
  writeFileSync(join(base, "first.txt"), first);
  cfg.tests.cmd = `echo run >> ../runs.txt; : {files}; if [ -f ../again ]; then ${then}; else touch ../again; cat ../first.txt; exit 1; fi`;
  put("a.test.js", "// a test\n");
};
const runs = () => readFileSync(join(base, "runs.txt"), "utf8").trim().split(/\s+/).length;

test("[spec] tests that timed out get one more run, and pass if that does", async () => {
  runner("(fail) A > slow [5000.85ms]\n  ^ this test timed out after 5000ms.\n", "exit 0");
  const g = await runGate(cfg, root, { protect: true });
  expect(g.ok).toBe(true);
  expect(g.warnings.join()).toContain("timed out");
  expect(runs()).toBe(2);
}, 30_000);

test("a test that times out twice fails, and a plain failure is not run again", async () => {
  runner("  ^ this test timed out after 5000ms.\n", "echo '(fail) A > hangs [5000ms]'; exit 1");
  expect((await runGate(cfg, root, { protect: true })).ok).toBe(false);
  expect(runs()).toBe(2);
  rmSync(join(base, "again"));
  runner("(fail) A > wrong [1ms]\n", "exit 0");
  expect((await runGate(cfg, root, { protect: true })).ok).toBe(false);
  expect(runs()).toBe(3);
}, 30_000);

test("[spec] a failed test is named even when the output that says so was trimmed", async () => {
  runner(`(fail) A > early one [1ms]\n${"(pass) noise\n".repeat(300)}`, "exit 0");
  const g = await runGate(cfg, root, { protect: true });
  expect(g.failures[0].detail).toContain("A > early one");
  const logged = readFileSync(join(base, "state", "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(logged.at(-1).reasons.tests).toEqual(["A > early one"]);
}, 30_000);

test("a test run with no named failure still says why", () => {
  expect(failureReasons("tests", "error: Cannot find module '@x/utils' from 'C:\\a.ts'\n")).toEqual(["Cannot find module '@x/utils'"]);
  expect(failureReasons("tests", "…\n(test run stopped after 600s)")).toEqual(["test run stopped after 600s"]);
});

test("[spec] an agent whose sandbox can't write the event log still gets a verdict; elsewhere the error shows", async () => {
  const log = join(base, "state", "events.jsonl");
  mkdirSync(join(base, "state"));
  writeFileSync(log, "");
  chmodSync(log, 0o444); // read-only: EPERM on Windows, EACCES elsewhere
  try {
    expect(() => event({ type: "gate" })).toThrow();
    process.env.FACTORY_ROLE = "worker";
    put("notes.txt", "x\n");
    expect((await runGate(cfg, root, { protect: true })).ok).toBe(true);
  } finally {
    chmodSync(log, 0o644);
  }
}, 30_000);

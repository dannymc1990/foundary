// When the loop starts a sensing round by itself (snapshotDue in lib/loop.js): a timed round is skipped
// when it would only repeat the last one. Uses a throwaway repo.
// Run with: bun test ./test/snapshotdue.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaults } from "../lib/config";
import { git, head } from "../lib/git";
import { snapshotDue } from "../lib/loop";
import { create, setStatus } from "../lib/queue";

const env = { FACTORY_ROOT: process.env.FACTORY_ROOT, FACTORY_STATE: process.env.FACTORY_STATE };
let base;
let state;
let cfg;

const commit = () => git(["commit", "-q", "--allow-empty", "-m", "change"]);

/** The last round ran this many minutes ago, at the current commit. */
function sensed(minutesAgo, mergedSinceSnapshot = 0) {
  const dir = join(state, "snapshots", "2026-01-01T00-00-00-000Z");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ commit: head() }));
  const lastSnapshotAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  writeFileSync(join(state, "loop.json"), JSON.stringify({ lastSnapshotAt, mergedSinceSnapshot, completedSinceMonitor: 0 }));
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "factory-due-"));
  const root = join(base, "repo");
  state = join(base, "state");
  mkdirSync(root);
  process.env.FACTORY_ROOT = root;
  process.env.FACTORY_STATE = state;
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  commit();
  cfg = structuredClone(defaults);
});

afterEach(() => {
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("the first round is always due", () => {
  expect(snapshotDue(cfg)).toBe(true);
});

test("a timed round is skipped while nothing has changed", () => {
  sensed(cfg.snapshot.everyMinutes + 1);
  expect(snapshotDue(cfg)).toBe(false);
});

test("a new commit makes a timed round due, but not before its time", () => {
  sensed(cfg.snapshot.everyMinutes + 1);
  commit();
  expect(snapshotDue(cfg)).toBe(true);
  sensed(1);
  commit();
  expect(snapshotDue(cfg)).toBe(false);
});

test("a merged ticket waiting to be verified makes a timed round due without new commits", () => {
  sensed(cfg.snapshot.everyMinutes + 1);
  const t = create({ title: "Fix the thing", kind: "bug", area: ["src"], acceptance: ["it works"], source: "human" });
  setStatus(t, "verify", "merged");
  expect(snapshotDue(cfg)).toBe(true);
});

test("enough merges start a round before the time is up", () => {
  sensed(1, cfg.snapshot.everyMerged);
  expect(snapshotDue(cfg)).toBe(true);
});

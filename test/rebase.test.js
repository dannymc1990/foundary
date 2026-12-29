// Resolving a rebase in place (lib/git.js): the plumbing autoMerge drives while a worker edits the
// conflicted files. Uses a throwaway repo. Run with: bun test ./test/rebase.test.js
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { behindMain, conflictedFiles, filesWithMarkers, git, rebasing, stepRebase } from "../lib/git";

let dir;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

/** main and a ticket branch that both change line 2 of a.txt; main has moved on. Checked out: ticket. */
function conflictRepo() {
  dir = mkdtempSync(join(tmpdir(), "factory-rebase-"));
  const g = (...a) => git(["-c", "user.name=t", "-c", "user.email=t@t", ...a], dir);
  g("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n");
  g("add", "-A");
  g("commit", "-qm", "base");
  g("checkout", "-qb", "ticket");
  writeFileSync(join(dir, "a.txt"), "one\nTWO from ticket\nthree\n");
  g("commit", "-qam", "ticket");
  g("checkout", "-q", "main");
  writeFileSync(join(dir, "a.txt"), "one\ntwo from main\nthree\n");
  g("commit", "-qam", "main moved");
  g("checkout", "-q", "ticket");
  return g;
}

test("a conflicting rebase stops with the conflicted file and its markers reported", () => {
  conflictRepo();
  expect(behindMain(dir, "main")).toBe(true);
  expect(git(["rebase", "main"], dir).code).not.toBe(0);
  expect(rebasing(dir)).toBe(true);
  expect(conflictedFiles(dir)).toEqual(["a.txt"]);
  expect(filesWithMarkers(dir, ["a.txt"])).toEqual(["a.txt"]);
});

test("[spec] a stopped rebase is seen in a linked worktree too, where git gives absolute paths", () => {
  const g = conflictRepo();
  g("checkout", "-q", "main");
  const wt = `${dir}-wt`;
  try {
    g("worktree", "add", "-q", wt, "ticket");
    expect(rebasing(wt)).toBe(false);
    git(["-c", "user.name=t", "-c", "user.email=t@t", "rebase", "main"], wt);
    expect(rebasing(wt)).toBe(true);
    expect(conflictedFiles(wt)).toEqual(["a.txt"]);
  } finally {
    rmSync(wt, { recursive: true, force: true });
  }
});

test("once the file is resolved, stepping the rebase finishes it on top of main", () => {
  const g = conflictRepo();
  git(["rebase", "main"], dir);
  writeFileSync(join(dir, "a.txt"), "one\ntwo from main, TWO from ticket\nthree\n");
  expect(filesWithMarkers(dir, ["a.txt"])).toEqual([]);
  // the factory sets no identity of its own: the test repo needs one for the rebased commit
  g("config", "user.name", "t");
  g("config", "user.email", "t@t");
  expect(stepRebase(dir).code).toBe(0);
  expect(rebasing(dir)).toBe(false);
  expect(behindMain(dir, "main")).toBe(false);
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toContain("TWO from ticket");
});

test("a resolution identical to main skips the now-empty commit instead of stalling", () => {
  const g = conflictRepo();
  g("config", "user.name", "t");
  g("config", "user.email", "t@t");
  git(["rebase", "main"], dir);
  writeFileSync(join(dir, "a.txt"), "one\ntwo from main\nthree\n");
  expect(stepRebase(dir).code).toBe(0);
  expect(rebasing(dir)).toBe(false);
  expect(git(["rev-parse", "HEAD"], dir).out).toBe(git(["rev-parse", "main"], dir).out);
});

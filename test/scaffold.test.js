// What an install adds to a repo (lib/scaffold.js) and when it must not. Run with: bun test ./test/scaffold.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { git } from "../lib/git";
import { kitFiles, PACKAGE_DIR, scaffold, skipReason } from "../lib/scaffold";

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "foundary-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const read = (f) => readFileSync(join(dir, f), "utf8");

test("[spec] a fresh repo gets the agents, skills, shared context and hooks", () => {
  scaffold(dir);
  for (const f of [
    ".agents/agents/worker.md",
    ".agents/skills/foundary/SKILL.md",
    ".agents/context/common.md",
    ".claude/agents/worker.md",
    ".claude/skills/foundary/SKILL.md",
  ])
    expect({ f, there: existsSync(join(dir, f)) }).toEqual({ f, there: true });
  for (const script of ["pre-command.js", "pre-edit.js", "post-edit.js"]) expect(read(".agents/hooks.json")).toContain(`node_modules/foundary/hooks/${script}`);
  for (const script of ["pre-edit.js", "post-edit.js"]) expect(read(".claude/settings.json")).toContain(`node_modules/foundary/hooks/${script}`);
});

test("[spec] running it again changes nothing", () => {
  scaffold(dir);
  const before = read(".claude/settings.json") + read(".agents/hooks.json");
  expect(scaffold(dir)).toEqual({ created: [], replaced: [], differ: [], hooks: [], ignored: false });
  expect(read(".claude/settings.json") + read(".agents/hooks.json")).toBe(before);
});

test("[spec] your own files and settings survive; force replaces agents but never the context", () => {
  mkdirSync(join(dir, ".agents/agents"), { recursive: true });
  mkdirSync(join(dir, ".agents/context"), { recursive: true });
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(join(dir, ".agents/agents/scribe.md"), "mine");
  writeFileSync(join(dir, ".agents/context/common.md"), "facts");
  writeFileSync(join(dir, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }));

  expect(scaffold(dir).differ).toEqual([".agents/agents/scribe.md"]);
  expect(read(".agents/agents/scribe.md")).toBe("mine");
  expect(JSON.parse(read(".claude/settings.json")).permissions.allow).toEqual(["Bash(ls)"]);

  expect(scaffold(dir, { force: true }).replaced).toEqual([".agents/agents/scribe.md"]);
  expect(read(".agents/agents/scribe.md")).toContain("# scribe");
  expect(read(".agents/context/common.md")).toBe("facts");
});

test("[spec] the state folder is git-ignored: added to your .gitignore once, or a new one", () => {
  expect(scaffold(dir).ignored).toBe(true);
  expect(read(".gitignore")).toBe("# software factory runtime state\n.foundary/\n");

  writeFileSync(join(dir, ".gitignore"), "node_modules\r\ndist"); // yours, with CRLF and no final newline
  expect(scaffold(dir).ignored).toBe(true);
  expect(read(".gitignore")).toBe("node_modules\r\ndist\r\n\r\n# software factory runtime state\r\n.foundary/\r\n");
  expect(scaffold(dir).ignored).toBe(false);

  writeFileSync(join(dir, ".gitignore"), "/.foundary\n"); // already there, spelled differently
  expect(scaffold(dir).ignored).toBe(false);
});

test("a settings file that is not valid JSON is reported, not overwritten", () => {
  mkdirSync(join(dir, ".claude"));
  writeFileSync(join(dir, ".claude/settings.json"), "{ // a comment\n}");
  expect(() => scaffold(dir)).toThrow("not valid JSON");
  expect(read(".claude/settings.json")).toBe("{ // a comment\n}");
});

test("[spec] installs in a worktree, a subfolder, CI or by a factory agent add nothing", () => {
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "sub"), { recursive: true });
  expect(skipReason(repo, git, {})).toBeNull(); // no git yet
  git(["init", "-q", "-b", "main"], repo);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], repo);
  git(["worktree", "add", "-q", "-b", "t-1", join(dir, "wt")], repo);
  expect(skipReason(repo, git, {})).toBeNull();
  expect(skipReason(join(repo, "sub"), git, {})).toContain("not the root");
  expect(skipReason(join(dir, "wt"), git, {})).toContain("worktree");
  expect(skipReason(repo, git, { CI: "1" })).toBe("CI");
  expect(skipReason(repo, git, { FACTORY_ROLE: "worker" })).toContain("factory agent");
  expect(skipReason(PACKAGE_DIR, git, {})).toContain("itself");
});

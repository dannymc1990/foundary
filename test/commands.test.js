// Shell commands factory agents may run on Antigravity (lib/commands.js, hooks/pre-command.js).
// Run with: bun test ./test/commands.test.js
import { expect, test } from "bun:test";

import { checkCommand, parseRule, rulesFor, splitCommand } from "../lib/commands";
import { defaults } from "../lib/config";

const cfg = {
  harness: {
    bash: { worker: ["Bash(bun:*)", "Bash(git status:*)", "Bash(ls)"], sensor: ["Bash(git log:*)"] },
    allowWorker: ["Bash(git archive:*)", "Read"],
  },
};

test("Claude Code Bash rules become prefixes or exact commands; other tools are ignored", () => {
  expect(parseRule("Bash(git status:*)")).toEqual({ prefix: "git status" });
  expect(parseRule("Bash(ls)")).toEqual({ exact: "ls" });
  expect(parseRule("Read")).toBeNull();
});

test("workers get bash.worker plus allowWorker; other roles only their own list", () => {
  expect(rulesFor(cfg, "worker", "worker")).toHaveLength(4);
  expect(rulesFor(cfg, "sensor", "sensor-ux")).toEqual([{ prefix: "git log" }]);
  expect(rulesFor(cfg, "monitor", "monitor")).toEqual([]);
});

test("a command passes only if every chained part matches a rule, and quoted pipes are not splits", () => {
  const rules = rulesFor(cfg, "worker", "worker");
  expect(checkCommand("bun test test/x.test.js", rules).ok).toBe(true);
  expect(checkCommand("git status --short && bun foundary gate", rules).ok).toBe(true);
  expect(checkCommand('bun -e "a|b"', rules).ok).toBe(true);
  expect(checkCommand("git archive -o a.tar HEAD src", rules).ok).toBe(true);
  expect(checkCommand("bunx biome lint", rules).ok).toBe(false); // "bun" is not a prefix of "bunx"
  expect(checkCommand("ls -la", rules).ok).toBe(false); // exact rule
  expect(checkCommand("bun --version | head -1", rules).denied).toEqual(["head -1"]);
  expect(checkCommand("git status; rm -rf src", rules).denied).toEqual(["rm -rf src"]);
});

test("splitCommand handles &&, ||, ;, | and newlines", () => {
  expect(splitCommand("a && b || c; d | e\nf")).toEqual(["a", "b", "c", "d", "e", "f"]);
});

test("read-only agents may run only their own `bun foundary` commands", () => {
  expect(checkCommand('bun foundary ask "why?"', rulesFor(defaults, "sensor")).ok).toBe(true);
  expect(checkCommand('bun foundary ask "why?"', rulesFor(defaults, "readonly")).ok).toBe(true);
  expect(checkCommand("bun foundary report", rulesFor(defaults, "monitor")).ok).toBe(true);
  expect(checkCommand("bun foundary accept 1", rulesFor(defaults, "sensor")).ok).toBe(false);
});

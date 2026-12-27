#!/usr/bin/env bun
// Harness-agnostic PreToolUse hook for file edits/writes (Claude Code & Antigravity).
// Blocks factory agents from:
//   - editing any file when running as a read-only role (sensor, readonly)
//   - editing protected paths (lint config, agent files, the factory itself) when acting as a worker
//   - adding suppressions or focused/skipped tests to code files
// Interactive sessions you drive yourself (no FACTORY_ROLE) are never blocked.
import { loadConfig } from "../lib/config";
import { checkoutRoot, matchesAny } from "../lib/util";
import { parseHookInput, preAllow, preDeny, resolveHookPath } from "./protocol";

const parsed = parseHookInput(await Bun.stdin.text());
const role = process.env.FACTORY_ROLE;
if (!role || !parsed.filePath) preAllow(parsed.protocol);

if (role === "sensor" || role === "readonly") {
  preDeny(parsed.protocol, `Blocked: role "${role}" is read-only and may not edit files.`);
}

const cfg = await loadConfig();
const root = checkoutRoot(parsed.cwd ?? process.cwd());
const { rel } = resolveHookPath(root, parsed.filePath);

if (role === "worker" && matchesAny(rel, cfg.gate.protectedPaths)) {
  preDeny(
    parsed.protocol,
    `Blocked: ${rel} is a protected path. Workers don't change lint/test config, docs, agent files or the factory. If the rule itself is wrong, say so in your final report instead.`,
  );
}

const isCode = cfg.standards.codeExtensions.some((e) => rel.endsWith(e));
if (isCode) {
  for (const p of cfg.gate.forbiddenPatterns) {
    const re = new RegExp(p, "g");
    const n = (parsed.added.match(re) ?? []).length - (parsed.removed.match(re) ?? []).length;
    if (n > 0) {
      preDeny(
        parsed.protocol,
        `Blocked: this edit adds /${p}/ to ${rel}. Fix the underlying problem instead of suppressing or skipping it.`,
      );
    }
  }
}

preAllow(parsed.protocol);

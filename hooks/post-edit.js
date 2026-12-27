#!/usr/bin/env bun
// Harness-agnostic PostToolUse hook for file edits/writes (Claude Code & Antigravity).
// Auto-fixes formatting/safe lint fixes on the edited file, then reports what is left.
// Remaining errors are fed straight back to the agent so it fixes them now rather than at the gate.
// Runs for you in interactive sessions too.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../lib/config";
import { checkoutRoot, sh, trimOutput } from "../lib/util";
import { parseHookInput, postFail, postOk, resolveHookPath } from "./protocol";

const parsed = parseHookInput(await Bun.stdin.text());
if (parsed.error || !parsed.filePath) postOk(parsed.protocol);

const cwd = checkoutRoot(parsed.cwd ?? process.cwd());
const { absPath, rel } = resolveHookPath(cwd, parsed.filePath);
if (!existsSync(absPath)) postOk(parsed.protocol);
// installed but not set up (`bun foundary init`): there are no standards to hold the code to yet
if (!existsSync(join(cwd, "factory.config.js"))) postOk(parsed.protocol);

const cfg = await loadConfig();
if (!cfg.standards.codeExtensions.some((e) => rel.endsWith(e))) postOk(parsed.protocol);

const target = rel.startsWith("..") ? absPath.replace(/\\/g, "/") : rel;
const q = `'${target.replace(/'/g, "'\\''")}'`;
if (cfg.standards.fileFix) sh(cfg.standards.fileFix.replace("{file}", q), { cwd });
if (!cfg.standards.fileCheck) postOk(parsed.protocol);
const r = sh(cfg.standards.fileCheck.replace("{file}", q), { cwd });
if (r.code !== 0) {
  postFail(
    parsed.protocol,
    `Standards check failed for ${rel} — fix before moving on:\n${trimOutput(r.out, 40, 4000)}`,
  );
}
postOk(parsed.protocol);

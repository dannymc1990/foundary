// Every version of the agent and skill files the package has shipped, as hashes (lib/kit-history.json).
// An update uses it to tell a copy nobody touched (replace it) from one the repo adapted (keep it).
// Run `bun run kit` after changing a file in .agents or .claude; a test fails until you do.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { KIT_DIRS, kitFiles, kitHash, PACKAGE_DIR, readKit } from "./scaffold";
import { readJson, run } from "./util";

const FILE = join(PACKAGE_DIR, "lib", "kit-history.json");

if (import.meta.main) {
  const git = (...args) => run(["git", ...args], { cwd: PACKAGE_DIR }).out;
  // start from what is recorded: a shallow clone must not forget old versions
  const seen = new Map(Object.entries(readJson(FILE, {})).map(([f, hashes]) => [f, new Set(hashes)]));
  const add = (f, text) => seen.set(f, (seen.get(f) ?? new Set()).add(kitHash(text)));
  for (const sha of git("log", "--reverse", "--format=%H", "--", ...KIT_DIRS).split("\n").filter(Boolean))
    for (const f of git("ls-tree", "-r", "--name-only", sha, "--", ...KIT_DIRS).split("\n").filter(Boolean)) add(f, git("show", `${sha}:${f}`));
  for (const { from, to, context } of kitFiles()) if (!context) add(to, readKit(from));
  writeFileSync(FILE, `${JSON.stringify(Object.fromEntries([...seen].sort(([a], [b]) => (a < b ? -1 : 1)).map(([f, h]) => [f, [...h]])), null, 2)}\n`);
}

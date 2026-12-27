// What a repo already has that `bun foundary init` can use as it is: its test runner, standards and roadmap.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./util";

// --no-install: a missing runner is an error, not a download of whatever has that name on npm.
const RUNNERS = {
  vitest: {
    configs: /^vitest\.(config|workspace)\.([cm]?[jt]s|json)$/,
    cmd: "bunx --no-install vitest run {files}",
    fullCmd: "bunx --no-install vitest run",
    globs: ["**/*.{test,spec}.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
  },
  jest: {
    configs: /^jest\.config\.([cm]?[jt]s|json)$/,
    // by path: Jest reads plain arguments as regular expressions, and [id].test.ts is not one
    cmd: "bunx --no-install jest --runTestsByPath {files}",
    fullCmd: "bunx --no-install jest",
    globs: ["**/*.{test,spec}.{js,jsx,mjs,cjs,ts,tsx,mts,cts}", "**/__tests__/**/*.{js,jsx,ts,tsx}"],
  },
};

/**
 * The `tests` options for the runner a repo uses: the one its test script names, else one it has a config
 * file for, else one it depends on. Null for `bun test`, which the defaults already fit, and unknown runners.
 */
export function detectTests(root) {
  const pj = readJson(join(root, "package.json"), {});
  const files = readdirSync(root);
  const deps = { ...pj.dependencies, ...pj.devDependencies };
  const script = pj.scripts?.test ?? "";
  const names = Object.keys(RUNNERS);
  const inScript = names.find((n) => new RegExp(`\\b${n}\\b`).test(script));
  if (!inScript && /\bbun test\b/.test(script)) return null;
  const configOf = (n) => files.find((f) => RUNNERS[n].configs.test(f));
  const name = inScript ?? names.find(configOf) ?? names.find((n) => n in deps);
  if (!name) return null;
  const { cmd, fullCmd, globs } = RUNNERS[name];
  return { cmd, fullCmd, globs: [...globs], config: configOf(name) ?? null };
}

/** The first file matching one of `patterns`, best pattern first; each is looked for in every one of `dirs`. */
function findDoc(root, dirs, patterns, accept = () => true) {
  const found = dirs.flatMap((d) =>
    existsSync(join(root, d)) ? readdirSync(join(root, d), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => ({ name: e.name, path: d ? `${d}/${e.name}` : e.name })) : [],
  );
  for (const p of patterns) {
    const hit = found.find((f) => p.test(f.name) && accept(f.path));
    if (hit) return hit.path;
  }
  return null;
}

/** The repo's own code standards: a document named for them, else a general one with a section on them. */
export function detectStandards(root) {
  const named = [/^cod(e|ing)[-_ ]?(standards?|style|conventions?|guidelines?)\.md$/i, /^(standards|style[-_ ]?guide|conventions)\.md$/i];
  const section = /^#{1,6}\s.*\b(standards?|style|conventions?|guidelines?)\b/im;
  return (
    findDoc(root, ["docs", "", ".github"], named) ??
    findDoc(root, ["", "docs", ".github"], [/^agents\.md$/i, /^claude\.md$/i, /^contributing\.md$/i], (f) => section.test(readFileSync(join(root, f), "utf8")))
  );
}

export function detectRoadmap(root) {
  return findDoc(root, ["docs", "", ".github"], [/^roadmap\.md$/i]);
}

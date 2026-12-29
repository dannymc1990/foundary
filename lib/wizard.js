// The questions of `bun foundary init`: from detected defaults to the values of foundary.config.js.
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { defaults } from "./config";
import { detectRoadmap, detectStandards, detectTests } from "./detect";
import { detectLinter } from "./linters";
import { BACK, CANCEL, input, REST, select } from "./menu";
import { formatValue, getPath, parseValue, PROPERTIES, setPath } from "./properties";
import { matchesAny, readJson } from "./util";

/** What --lite asks; the full run asks these first too. */
export const LITE = ["ui.appName", "mainBranch"];

/** The branch the repo merges into: the remote's default, else main or master, else the one checked out. */
function detectMainBranch(root, git) {
  const remote = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root);
  if (remote.code === 0) return remote.out.trim().replace(/^origin\//, "");
  for (const b of ["main", "master"]) if (git(["rev-parse", "--verify", "--quiet", `refs/heads/${b}`], root).code === 0) return b;
  const here = git(["symbolic-ref", "--short", "HEAD"], root);
  return (here.code === 0 && here.out.trim()) || defaults.mainBranch;
}

/** Every property with its default, fitted to this repo. `fallbackLinter`: used when the repo has none. */
export function initialValues(root, git, fallbackLinter) {
  const v = structuredClone(defaults);
  v.ui.appName = readJson(join(root, "package.json"), {}).name || basename(root) || defaults.ui.appName;
  v.mainBranch = detectMainBranch(root, git);
  v.linter = detectLinter(root) ?? fallbackLinter;
  if (!existsSync(join(root, "tsconfig.json"))) v.gate.typecheck = null;
  const tests = detectTests(root);
  if (tests) {
    const { config, ...commands } = tests;
    Object.assign(v.tests, commands);
    if (config) v.tests.fullSuiteTriggers.push(config);
  }
  v.standards.doc = detectStandards(root) ?? v.standards.doc;
  v.roadmap.file = detectRoadmap(root);
  // workers may not edit the rules or the plan they are given, wherever the repo keeps them
  for (const f of [v.standards.doc, v.roadmap.file]) if (f && !matchesAny(f, v.gate.protectedPaths)) v.gate.protectedPaths.push(f);
  return v;
}

/**
 * Ask about each property in `keys`, starting on the value in `values`.
 * @returns the new values, or null when cancelled. Nothing is written here.
 */
export async function askProperties(term, values, keys) {
  const out = structuredClone(values);
  const specs = keys.map((k) => PROPERTIES.find((s) => s.key === k));
  term.print([["Enter keeps the value shown · type to replace it · Tab edits it", dim], ["Shift+Tab goes back · Ctrl-D keeps all the rest · Esc cancels", dim], [""]]);
  for (let i = 0; i < specs.length; ) {
    const spec = specs[i];
    const now = getPath(out, spec.key);
    const q = { title: `(${i + 1}/${specs.length}) ${spec.key}`, help: helpFor(spec) };
    const r =
      spec.type === "enum" || spec.type === "bool"
        ? await select(term, { ...q, initial: now, options: (spec.options ?? [true, false]).map((o) => ({ value: o, label: String(o), hint: spec.hints?.[o] })) })
        : await input(term, { ...q, initial: formatValue(spec, now), parse: (t) => parseValue(spec, t, out) });
    if (r.action === CANCEL) return null;
    if (r.action === REST) {
      // an earlier answer can make a later default impossible (a harness that is gone): stop at that one
      const bad = specs.findIndex((s, j) => j >= i && problem(s, out));
      if (bad < 0) break;
      term.print([[`${specs[bad].key} needs an answer: ${problem(specs[bad], out)}`]]);
      i = bad;
      continue;
    }
    if (r.action === BACK) {
      i = Math.max(0, i - 1);
      continue;
    }
    setPath(out, spec.key, r.value);
    term.print([[`✓ ${spec.key}  ${formatValue(spec, r.value)}`, dim]]);
    i++;
  }
  term.print([[""]]);
  return out;
}

const dim = (s) => `\x1b[2m${s}\x1b[0m`;

function problem(spec, values) {
  try {
    parseValue(spec, formatValue(spec, getPath(values, spec.key)), values);
    return null;
  } catch (e) {
    return e.message;
  }
}

function helpFor(s) {
  const kind = { int: "A whole number", number: "A number", strings: "A list, separated by commas", rules: "A list, separated by commas", json: "JSON" }[s.type];
  const range = s.min !== undefined && s.max !== undefined ? ` from ${s.min} to ${s.max}` : s.min !== undefined ? `, at least ${s.min}` : "";
  return [s.help, kind && `${kind}${range}.`, s.nullable && `none: ${s.none}.`, s.off && "off: turn it off."].filter(Boolean).join(" ");
}

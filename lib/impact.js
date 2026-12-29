// Test impact analysis: run only the tests that (transitively) import a changed file,
// in small chunks so one process never holds the whole suite in memory.
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";

import { matchesAny, run, shAsync, trimOutput } from "./util";

// git lists files with "/" everywhere: Windows' own join would give "\\" and never match them
const { dirname, join, normalize, relative } = posix;

const EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const IMPORT_RE =
  /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]|mock\.module\(\s*['"]([^'"]+)['"]/g;

function stripJsonComments(s) {
  return s
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str) => str ?? "")
    .replace(/,(\s*[}\]])/g, "$1");
}

function readJsonc(path) {
  try {
    return JSON.parse(stripJsonComments(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/**
 * @typedef {(spec: string, fromFile: string) => string | null} Resolver
 */

function makeResolver(root, files) {
  const tryFile = (p) => {
    const rel = normalize(p);
    if (files.has(rel)) return rel;
    const noExt = rel.replace(/\.(m|c)?js$/, "");
    for (const e of EXTS) if (files.has(noExt + e)) return noExt + e;
    for (const e of EXTS) if (files.has(join(rel, `index${e}`))) return join(rel, `index${e}`);
    return null;
  };

  // tsconfig paths
  const ts = readJsonc(join(root, "tsconfig.json"));
  const baseUrl = ts?.compilerOptions?.baseUrl ?? ".";
  const paths = Object.entries(ts?.compilerOptions?.paths ?? {});

  // workspace packages: name -> dir
  const pkgs = new Map();
  for (const f of files) {
    if (!f.endsWith("package.json") || f.includes("node_modules")) continue;
    const pj = readJsonc(join(root, f));
    if (pj?.name) pkgs.set(pj.name, dirname(f));
  }

  return (spec, from) => {
    if (spec.startsWith(".")) return tryFile(join(dirname(from), spec));
    for (const [pattern, targets] of paths) {
      const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace("*", "(.*)")}$`);
      const m = spec.match(re);
      if (!m) continue;
      for (const t of targets) {
        const hit = tryFile(join(baseUrl, t.replace("*", m[1] ?? "")));
        if (hit) return hit;
      }
    }
    const parts = spec.split("/");
    const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    const sub = parts.slice(spec.startsWith("@") ? 2 : 1).join("/");
    const dir = pkgs.get(name);
    if (dir) {
      if (sub) return tryFile(join(dir, sub)) ?? tryFile(join(dir, "src", sub));
      const pj = readJsonc(join(root, dir, "package.json")) ?? {};
      const entry =
        typeof pj.exports === "string"
          ? pj.exports
          : (pj.exports?.["."]?.import ?? pj.exports?.["."] ?? pj.module ?? pj.main);
      return (
        (typeof entry === "string" && tryFile(join(dir, entry))) ||
        tryFile(join(dir, "src", "index")) ||
        tryFile(join(dir, "index"))
      );
    }
    return null;
  };
}

export function listFiles(root) {
  const a = run(["git", "ls-files"], { cwd: root }).out.split("\n");
  const b = run(["git", "ls-files", "--others", "--exclude-standard"], { cwd: root }).out.split("\n");
  return [...new Set([...a, ...b].filter((f) => f && existsSync(join(root, f))))];
}

/** Returns the test files affected by `changed`, or "all" when a config file changed. */
export function impactedTests(cfg, root, changed) {
  // a root-level config change (deps, compiler, test runner) can affect anything
  if (changed.some((f) => cfg.tests.fullSuiteTriggers.includes(f))) return { tests: "all", uncovered: [] };
  const all = listFiles(root);
  const fileSet = new Set(all);
  const code = all.filter((f) => EXTS.some((e) => f.endsWith(e)) && !f.includes("node_modules/"));
  const tests = code.filter((f) => matchesAny(f, cfg.tests.globs));
  const resolve = makeResolver(root, fileSet);

  // reverse dependency graph: file -> files that import it
  const importers = new Map();
  for (const f of code) {
    let src = "";
    try {
      src = readFileSync(join(root, f), "utf8");
    } catch {
      continue;
    }
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5];
      if (!spec) continue;
      const dep = resolve(spec, f);
      if (!dep) continue;
      if (!importers.has(dep)) importers.set(dep, new Set());
      importers.get(dep).add(f);
    }
  }

  const testSet = new Set(tests);
  const hit = new Set();
  const uncovered = [];
  for (const c of changed) {
    if (!EXTS.some((e) => c.endsWith(e))) continue;
    const seen = new Set([c]);
    const stack = [c];
    let found = false;
    while (stack.length) {
      const cur = stack.pop();
      if (testSet.has(cur)) {
        hit.add(cur);
        found = true;
      }
      for (const imp of importers.get(cur) ?? []) {
        if (!seen.has(imp)) {
          seen.add(imp);
          stack.push(imp);
        }
      }
    }
    if (!found && !testSet.has(c)) uncovered.push(c);
  }
  return { tests: [...hit].sort(), uncovered };
}

// how Bun, Vitest and Jest say that one test hit its time limit
const TEST_TIMEOUT = /timed out (?:after|in) \d+ ?ms|exceeded timeout of \d+ ?ms/i;

/**
 * Run one test command. A failure that involves a test's time limit gets one more run: with several
 * workers, gates and a snapshot on one machine, healthy tests time out. A real failure fails again.
 */
async function runOnce(cfg, root, cmd) {
  const go = () => shAsync(cmd, { cwd: root, timeoutMs: cfg.tests.timeoutMs });
  let r = await go();
  let retried = false;
  if (r.code !== 0 && !r.timedOut && TEST_TIMEOUT.test(r.out)) {
    retried = true;
    r = await go();
  }
  const raw = r.timedOut ? `${r.out}\n(test run stopped after ${Math.round(cfg.tests.timeoutMs / 1000)}s)` : r.out;
  return { ok: r.code === 0, retried, raw };
}

/**
 * Run test files in chunks. Stops at the first failing chunk and returns its output: trimmed for the
 * agent (`output`), and whole (`raw`) to read the failed tests' names from. `retried`: a chunk only
 * passed on its second run, after timeouts.
 */
export async function runTests(cfg, root, tests) {
  if (tests === "all") {
    const r = await runOnce(cfg, root, cfg.tests.fullCmd);
    return { ok: r.ok, ran: "all", output: r.ok ? "" : trimOutput(r.raw, 80), raw: r.ok ? "" : r.raw, retried: r.ok && r.retried };
  }
  if (!tests.length) return { ok: true, ran: 0, output: "", raw: "", retried: false };
  let retried = false;
  for (let i = 0; i < tests.length; i += cfg.tests.chunkSize) {
    const chunk = tests.slice(i, i + cfg.tests.chunkSize).map((t) => `./${relative(root, join(root, t))}`);
    const r = await runOnce(cfg, root, cfg.tests.cmd.replace("{files}", chunk.map((c) => `'${c}'`).join(" ")));
    if (!r.ok) return { ok: false, ran: tests.length, output: trimOutput(r.raw, 80), raw: r.raw, retried: false };
    retried ||= r.retried;
  }
  return { ok: true, ran: tests.length, output: "", raw: "", retried };
}

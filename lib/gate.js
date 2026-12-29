// The gate: every change passes through here before it can merge.
// Mechanical standards live here (and in lint config), not in prose an agent may skim.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { changedFiles, deletedFiles, diffText, git, nameStatus } from "./git";
import { impactedTests, runTests } from "./impact";
import { event } from "./metrics";

import { matchesAny, shAsync, trimOutput } from "./util";

/**
 * @typedef {{
 *   ok: boolean;
 *   failures: { check: string; detail: string }[];
 *   warnings: string[];
 *   stats: {
 *     changed: number;
 *     srcFiles: number;
 *     testsAdded: number;
 *     specTestsAdded: number;
 *     testFilesModified: number;
 *     testsRun: number | "all";
 *   };
 * }} GateResult
 */

/**
 * The specific causes behind one failed check (lint rule ids, failing test names, TS error
 * codes), so the report can group failures that share a cause across tickets.
 */
export function failureReasons(check, text) {
  const uniq = (xs) => [...new Set(xs.map((x) => x.trim().slice(0, 160)).filter(Boolean))].slice(0, 20);
  const all = (re) => [...String(text).matchAll(re)].map((m) => m[1]);
  if (check === "lint") {
    // github reporter: only errors fail the gate, so warnings are not causes
    const errors = [
      ...all(/^::error (?:[^:\n]*,)?title=([^,:\n]+)/gm),
      ...all(/^\s+\d+:\d+\s+error\s.*?\s{2,}(\S+)\s*$/gm), // ESLint
    ];
    const rules = errors.length ? errors : all(/\b((?:lint|assist|suppressions)\/[A-Za-z]+\/[A-Za-z]+)/g);
    // no diagnostics at all: the linter itself did not run (missing dependencies, bad command)
    const first = String(text).split("\n").find((l) => l.trim()) ?? "no output";
    return uniq(rules.length ? rules : [`lint could not run: ${first}`]);
  }
  if (check === "typecheck") return uniq(all(/\b(TS\d{3,5})\b/g));
  if (check === "tests") {
    const names = all(/^\s*\(fail\) (.+?)(?: \[[\d.]+ ?m?s\])?\s*$/gm);
    // no test failed by name: a file that could not load, or a run that was cut off
    return uniq(names.length ? names : [...all(/^\s*error: (Cannot find (?:module|package) ['"][^'"]+['"])/gm), ...all(/^\((test run stopped after \d+s)\)$/gm)]);
  }
  return [];
}

/** Restore files matching `globs` to their state at the merge base (deleting ones it didn't have). Returns the paths put back. */
export function revertGenerated(cwd, base, globs) {
  const mb = git(["merge-base", base, "HEAD"], cwd).out.trim() || base;
  const hits = [...new Set([...changedFiles(cwd, base), ...deletedFiles(cwd, base)])].filter((f) => matchesAny(f, globs));
  for (const f of hits) {
    if (git(["cat-file", "-e", `${mb}:${f}`], cwd).code === 0) git(["checkout", mb, "--", f], cwd);
    else {
      git(["rm", "-q", "--cached", "--ignore-unmatch", "--", f], cwd);
      rmSync(join(cwd, f), { force: true });
    }
  }
  return hits;
}

const TEST_CASE_RE =/^\s*(?:it|test)(?:\.each\s*\([\s\S]*?\))?\s*\(\s*(['"`])(.*)/;

export async function runGate(cfg, cwd, opts = {}) {
  const failures = [];
  const warnings = [];
  /** @type {Record<string, string[]>} check → specific causes, recorded with the gate event */
  const reasons = {};
  const base = cfg.mainBranch;
  // 0. the gate's own fixer: put back generated files a worker's run rewrote (a build writing dist/), so a
  // mechanical slip doesn't fail the run. Only paths listed in gate.revert, and only on a worker's gate.
  if (opts.protect && !opts.staged && cfg.gate.revert?.length) {
    const back = revertGenerated(cwd, base, cfg.gate.revert);
    if (back.length) warnings.push(`reverted generated files (workers don't commit these): ${back.join(", ")}`);
  }
  const allChanged = changedFiles(cwd, base, { staged: opts.staged });
  const allDeleted = opts.staged ? [] : deletedFiles(cwd, base);
  const ignored = (f) => matchesAny(f, cfg.gate.ignore);
  const changed = allChanged.filter((f) => !ignored(f));
  const deleted = allDeleted.filter((f) => !ignored(f));
  const isCode = (f) => cfg.standards.codeExtensions.some((e) => f.endsWith(e));
  const isTest = (f) => matchesAny(f, cfg.tests.globs);
  const codeFiles = changed.filter((f) => isCode(f) && existsSync(join(cwd, f)));
  const diff = diffText(cwd, base, { staged: opts.staged });

  // 1. protected paths — the rules can't be weakened by the agents they constrain
  if (opts.protect) {
    const hits = [...allChanged, ...allDeleted].filter((f) => matchesAny(f, cfg.gate.protectedPaths));
    if (hits.length) reasons.protected = [...new Set(hits)].slice(0, 20);
    if (hits.length)
      failures.push({
        check: "protected",
        detail: `workers may not change: ${hits.join(", ")}. Revert these.`,
      });
  }

  // 2. forbidden patterns in added code lines (suppressions, .only/.skip)
  const forbidden = cfg.gate.forbiddenPatterns.map((p) => new RegExp(p));
  let file = "";
  let testsAdded = 0;
  let testsRemoved = 0;
  let specAdded = 0;
  const forbiddenHits = [];
  let snapshotAsserts = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.replace(/^\+\+\+ (b\/)?/, "");
      continue;
    }
    if (!isCode(file) || ignored(file)) continue;
    const added = line.startsWith("+") && !line.startsWith("+++");
    const removed = line.startsWith("-") && !line.startsWith("---");
    const body = line.slice(1);
    if (added)
      for (const re of forbidden)
        if (re.test(body)) {
          forbiddenHits.push(`${file}: ${body.trim().slice(0, 100)}`);
          reasons.forbidden = [...new Set([...(reasons.forbidden ?? []), re.source])];
        }
    if (isTest(file)) {
      const m = body.match(TEST_CASE_RE);
      if (m && added) {
        testsAdded++;
        if (m[2].includes("[spec]")) specAdded++;
      }
      if (m && removed) testsRemoved++;
      if (added && /toMatch(Inline)?Snapshot\(/.test(body)) snapshotAsserts++;
    }
  }
  if (forbiddenHits.length)
    failures.push({
      check: "forbidden",
      detail: `remove these (fix the cause instead of suppressing it):\n${forbiddenHits.slice(0, 15).join("\n")}`,
    });

  // 3. scope — the change should stay inside the ticket's area
  const area = opts.ticket?.area ?? [];
  if (area.length) {
    const inArea = (f) =>
      isTest(f) ||
      area.some(
        (a) =>
          matchesAny(f, [a]) || f.startsWith(a.replace(/\/?\*.*$/, "").replace(/\/$/, "") + "/") || f === a,
      );
    const outside = changed.filter(
      (f) => !inArea(f) && !["bun.lock", "bun.lockb", "package.json"].includes(f.split("/").pop()),
    );
    if (outside.length) {
      const msg = `changed files outside the ticket area (${area.join(", ")}): ${outside.join(", ")}`;
      cfg.gate.strictScope ? failures.push({ check: "scope", detail: msg }) : warnings.push(msg);
      if (cfg.gate.strictScope) reasons.scope = outside.slice(0, 20);
    }
  }

  // 4. test budget and brittleness signals
  const net = testsAdded - testsRemoved;
  const budget =
    opts.ticket?.testBudget ?? Math.max(cfg.gate.testBudget, (opts.ticket?.acceptance.length ?? 0) + 2);
  if (opts.ticket && net > budget)
    failures.push({
      check: "test-budget",
      detail: `${net} new test cases, budget is ${budget}. Keep one [spec] test per acceptance criterion and only the unit tests that guard genuinely tricky logic; delete the rest.`,
    });
  if (
    opts.ticket &&
    opts.ticket.acceptance.length &&
    specAdded === 0 &&
    ["feature", "bug", "ux"].includes(opts.ticket.kind)
  )
    warnings.push(
      "no [spec] tests added — each acceptance criterion should have one outcome test named with [spec].",
    );
  if (snapshotAsserts)
    warnings.push(`${snapshotAsserts} new snapshot assertion(s): prefer asserting the outcome that matters.`);
  const status = opts.staged ? [] : nameStatus(cwd, base);
  const testFilesModified = status.filter((s) => s.status === "M" && isTest(s.file)).length;
  if (testFilesModified && opts.ticket)
    warnings.push(
      `${testFilesModified} existing test file(s) edited: only change an existing test when the behaviour it checks was meant to change.`,
    );

  // 5. lint on changed code files
  if (cfg.gate.lint && codeFiles.length) {
    const lint = () => shAsync(cfg.gate.lint.replace("{files}", codeFiles.map((f) => `'${f}'`).join(" ")), { cwd });
    let r = await lint();
    // the gate's own fixer, as in step 0: formatting and other safe fixes shouldn't cost a worker run
    if (r.code !== 0 && opts.protect && !opts.staged && cfg.standards.fileFix) {
      for (const f of codeFiles) await shAsync(cfg.standards.fileFix.replace("{file}", `'${f}'`), { cwd });
      r = await lint();
      if (r.code === 0) warnings.push("lint failed, and the linter's own fixes cleared it (they are in the working tree)");
    }
    if (r.code !== 0) {
      failures.push({ check: "lint", detail: trimOutput(r.out, 50) });
      reasons.lint = failureReasons("lint", r.out);
    }
  }

  // 6. typecheck
  if (cfg.gate.typecheck && codeFiles.length) {
    const r = await shAsync(cfg.gate.typecheck, { cwd, timeoutMs: 10 * 60_000 });
    if (r.code !== 0) {
      failures.push({ check: "typecheck", detail: trimOutput(r.out, 50) });
      reasons.typecheck = failureReasons("typecheck", r.out);
    }
  }

  // 7. only the tests the change can affect
  let testsRun = 0;
  if (codeFiles.length || changed.some((f) => cfg.tests.fullSuiteTriggers.includes(f))) {
    const { tests, uncovered } = impactedTests(cfg, cwd, changed);
    const srcUncovered = uncovered.filter((f) => !isTest(f));
    if (srcUncovered.length) warnings.push(`no test reaches: ${srcUncovered.slice(0, 10).join(", ")}`);
    const r = await runTests(cfg, cwd, tests);
    testsRun = r.ran;
    if (r.retried) warnings.push("some tests timed out, then passed on a second run: machine load, not this change");
    if (!r.ok) {
      // from the whole output: the trimmed tail can leave out the test that failed
      reasons.tests = failureReasons("tests", r.raw);
      const cut = reasons.tests.filter((n) => !r.output.includes(n));
      failures.push({ check: "tests", detail: cut.length ? `also failed, above the trimmed output:\n${cut.map((n) => `- ${n}`).join("\n")}\n\n${r.output}` : r.output });
    }
  }

  const result = {
    ok: failures.length === 0,
    failures,
    warnings,
    stats: {
      changed: changed.length,
      srcFiles: codeFiles.filter((f) => !isTest(f)).length,
      testsAdded: net,
      specTestsAdded: specAdded,
      testFilesModified,
      testsRun,
    },
  };
  event({
    type: "gate",
    ok: result.ok,
    checks: failures.map((f) => f.check),
    reasons: Object.fromEntries(Object.entries(reasons).filter(([, v]) => v.length)),
    warnings: warnings.length,
    ...result.stats,
    ticket: opts.ticket?.id ?? process.env.FACTORY_TICKET,
  });
  return result;
}

export function formatGate(r) {
  const lines = [r.ok ? "GATE: PASS" : "GATE: FAIL"];
  lines.push(
    `changed ${r.stats.changed} files · tests run: ${r.stats.testsRun} · new tests: ${r.stats.testsAdded} (${r.stats.specTestsAdded} [spec])`,
  );
  for (const f of r.failures) lines.push(`\n✗ ${f.check}\n${f.detail}`);
  for (const w of r.warnings) lines.push(`! ${w}`);
  return lines.join("\n");
}

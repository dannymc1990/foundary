// The loop: sync → sense (snapshot + sensors, which also verify merged work) → triage features
// → dispatch tickets to general workers → gate → merge/review → monitor.
// Everything here is plain code. Models are only called for judgement: sensing, splitting, building, reflecting.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { runAgent } from "./runner";
import { categoryFor, refreshSettings, settingsPath, ticketHarness, worktreesDir, writeSavedSettings } from "./config";
import { formatGate, runGate } from "./gate";
import {
  aheadOfMain,
  behindMain,
  branchOf,
  commitAll,
  commitsSince,
  conflictedFiles,
  createWorktree,
  depsChanged,
  fastForwardMain,
  filesWithMarkers,
  git,
  gitAsync,
  head,
  isMerged,
  landedCommit,
  rebasing,
  removeWorktree,
  saveWork,
  setupWorktree,
  stepRebase,
} from "./git";
import { gradeRound, gradingPrompt, strictnessOf } from "./grading";
import { imagesForPrompt } from "./images";
import { event, readEvents, spentToday } from "./metrics";
import { explainNoChange, needsReportNudge, REPORT_NUDGE, worthConfirming } from "./nochange";
import { create, get, interjections, loadAll, nextTicket, propose, save, setStatus } from "./queue";
import { buildReport, freshProposals, pastProposals, promotionsPath, proposalsPath, reportMarkdown, saveReport } from "./report";
import { importRoadmap, resolveRoadmapFile } from "./roadmap";
import { workerRules } from "./rules";
import { mergeScribe, scribeAhead, scribeTask } from "./scribe";
import { adoptShots } from "./shot";
import { latestSnapshot, takeSnapshot } from "./snapshot";
import { CONTEXT_DIR, extractJson, readJson, readText, repoRoot, sleep, stateDir, writeJson } from "./util";

/**
 * @typedef {{
 *   lastSnapshotAt?: string;
 *   mergedSinceSnapshot: number;
 *   lastMonitorAt?: string;
 *   completedSinceMonitor: number;
 * }} LoopState
 */

const statePath = () => join(stateDir(), "loop.json");
const loadState = () => readJson(statePath(), { mergedSinceSnapshot: 0, completedSinceMonitor: 0 });
const saveState = (s) => writeJson(statePath(), s);
const flag = (name) => join(stateDir(), name);

let stopping = false;

function log(msg) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

function contextFor(...names) {
  return names
    .map((n) => readText(join(repoRoot(), CONTEXT_DIR, `${n}.md`)).trim())
    .filter(Boolean)
    .join("\n\n");
}

function overBudget(cfg) {
  return cfg.budget.dailyUsd !== null && spentToday() >= cfg.budget.dailyUsd;
}

// ---------------------------------------------------------------- sync

/**
 * Save what a stopped worker left in its checkout and have the ticket's next attempt start from it. Call it
 * before removing the checkout. If saving fails, the checkout stays (see removeWorktree) and this returns null.
 */
function keepWork(cfg, t) {
  let tip = null;
  try {
    tip = saveWork(cfg, t.id);
  } catch (e) {
    log(`${t.id}: ${e.message}`);
  }
  if (!tip) return null;
  t.resume = tip;
  if (!t.handedBack) t.unfinished = true;
  save(t);
  log(`${t.id}: kept its unfinished work (${tip.slice(0, 7)})`);
  return tip;
}

/** Tickets a human merged themselves move on to verification. Stale claims are released. */
export async function sync(cfg, opts = {}) {
  for (const t of loadAll()) {
    if (t.status === "review" && t.branch && isMerged(t.branch, cfg.mainBranch)) {
      setStatus(t, "verify", "merged by a human");
      event({ type: "merge", ticket: t.id, by: "human" });
      bumpMerged();
    }
    if (opts.releaseClaims && t.status === "claimed") {
      keepWork(cfg, t);
      setStatus(t, "open", "released: orchestrator restarted");
      await removeWorktree(cfg, t.id);
    }
  }
}

// Counters only: a failure here (a file lock on loop.json) must never undo or repeat a merge.
function bumpMerged() {
  try {
    const s = loadState();
    s.mergedSinceSnapshot++;
    s.completedSinceMonitor++;
    saveState(s);
  } catch (e) {
    log(`could not update merge counters: ${e.message}`);
  }
}

// ---------------------------------------------------------------- sensing

function ticketLine(t) {
  return `- ${t.id} [${t.status}] (${t.kind}) ${t.title}${t.area.length ? ` — area: ${t.area.join(", ")}` : ""}${t.dependsOn?.length ? ` — after: ${t.dependsOn.join(", ")}` : ""}`;
}

export async function sense(cfg, manifest) {
  const m = manifest ?? (await takeSnapshot(cfg));
  log(`snapshot ${m.id} at ${m.commit.slice(0, 8)}`);
  const s = loadState();
  s.lastSnapshotAt = new Date().toISOString();
  s.mergedSinceSnapshot = 0;
  saveState(s);

  const active = loadAll().filter((t) =>
    ["open", "triage", "claimed", "review", "verify", "blocked"].includes(t.status),
  );
  await Promise.all(
    cfg.sensors.map(async (sensor) => {
      const strictness = strictnessOf(cfg);
      const toVerify = active.filter(
        (t) => t.status === "verify" && (t.verifier ?? "sensor-health") === sensor,
      );
      const prompt = [
        `# Snapshot ${m.id}`,
        `Folder: ${m.dir}`,
        m.previous ? `Previous snapshot (for trends): ${m.previous}` : "No previous snapshot.",
        `Files: ${m.steps.map((x) => `${x.file} (exit ${x.exitCode})`).join(", ")}${m.screens.length ? `, screenshots: ${m.screens.join(", ")}, console.txt` : ""}`,
        "",
        "## Tickets already in flight — do not file duplicates",
        active
          .filter((t) => t.status !== "verify")
          .map(ticketLine)
          .join("\n") || "(none)",
        "",
        "## Merged tickets you must verify against this snapshot",
        toVerify.length
          ? toVerify.map((t) => `- ${t.id}: ${t.title}\n  acceptance: ${t.acceptance.join(" | ")}`).join("\n")
          : "(none)",
        "",
        `You may file at most ${cfg.queue.maxNewPerSensorPerRound} new tickets this round, priority 0-2. Before filing anything, check it against current main: run the test that would prove it, or grep for the feature. Do not file behaviour that already exists.`,
        "",
        gradingPrompt(strictness),
        contextFor("common", "sensors", sensor) ? `\n## Context\n${contextFor("common", "sensors", sensor)}` : "",
      ].join("\n");
      const r = await runAgent(cfg, sensor, prompt, { ticket: `round:${m.id}` });
      const out = extractJson(r.text);
      if (!out) {
        log(`${sensor}: no JSON in output (${r.error ?? "ok"})`);
        return;
      }
      const graded = gradeRound(out, strictness);
      for (const v of graded.verified) verify(cfg, v.id, !!v.survived, v.note, sensor);
      for (const d of graded.dropped) {
        event({ type: "finding_dropped", by: sensor, strictness, severity: d.severity ?? null, title: String(d.title ?? "") });
        if (d.shots) adoptShots(d.shots, undefined);
      }
      if (graded.dropped.length) log(`${sensor}: ${graded.dropped.length} finding(s) below the ${strictness} bar dropped`);
      const kind = sensor.replace("sensor-", "").replace("bugs", "bug");
      const drafts = graded.drafts.map((d) => ({
        ...d,
        kind: d.kind ?? kind,
        verifier: sensor,
      }));
      for (const d of drafts) if (d.causedBy) blame(cfg, d.causedBy, d.title, sensor);
      const { created, rejected } = propose(drafts, sensor, cfg);
      // screenshots taken for a draft (no id yet) move to the ticket it became, or go if it was rejected
      for (const d of drafts)
        if (d.shots) adoptShots(d.shots, created.find((t) => t.title === String(d.title ?? "").trim())?.id);
      log(
        `${sensor}: +${created.length} tickets, ${rejected.length} rejected, ${out.verified?.length ?? 0} verified`,
      );
    }),
  );
  await pruneMergedBranches(cfg);
}

/**
 * Delete the branches (and any leftover worktrees) of finished tickets whose work is already in
 * main. Auto-merges delete their branch straight away; this catches the rest: branches a human
 * merged, and dropped or failed tickets whose commits landed anyway. Unmerged branches are kept,
 * since they may still hold the only copy of some work.
 */
export async function pruneMergedBranches(cfg) {
  const pruned = [];
  for (const t of loadAll()) {
    if (!t.branch || !["done", "dropped", "failed"].includes(t.status)) continue;
    if (git(["rev-parse", "--verify", "--quiet", t.branch]).code !== 0) continue;
    if (!isMerged(t.branch, cfg.mainBranch)) continue;
    await removeWorktree(cfg, t.id);
    if (git(["branch", "-D", t.branch]).code === 0) pruned.push(t.branch);
  }
  if (pruned.length) log(`pruned ${pruned.length} merged branch${pruned.length === 1 ? "" : "es"}: ${pruned.join(", ")}`);
  return pruned;
}

function verify(cfg, id, survived, note, by) {
  const t = get(id);
  if (!t || t.status !== "verify") return;
  event({ type: "verify", ticket: t.id, survived, by, note });
  if (survived) return setStatus(t, "done", `survived snapshot (${by})`);
  t.attempts++;
  t.notes =
    `${t.notes ?? ""}\n\nPrevious attempt merged but did not hold up (${by}): ${note ?? "no detail"}`.trim();
  setStatus(t, t.attempts >= cfg.queue.maxAttempts ? "failed" : "open", `regressed: ${note ?? ""}`);
}

function blame(cfg, id, title, by) {
  const t = get(id);
  if (!t) return;
  event({ type: "regression_caused", ticket: t.id, by, title });
  if (t.status === "verify") verify(cfg, id, false, `caused a new problem: ${title}`, by);
}

// ---------------------------------------------------------------- triage (features → tickets)

export async function triage(cfg) {
  for (const f of loadAll().filter((t) => t.status === "triage")) {
    if (overBudget(cfg) || interjections(cfg).holding) return;
    log(`foreman: splitting ${f.id} "${f.title}"`);
    const prompt = [
      `# Feature ${f.id}: ${f.title}`,
      f.notes ? `\n${f.notes}` : "",
      f.area.length ? `\nArea hint: ${f.area.join(", ")}` : "",
      "\n## Tickets in flight\n" +
        (loadAll()
          .filter((t) => ["open", "claimed", "review"].includes(t.status))
          .map(ticketLine)
          .join("\n") || "(none)"),
      "\n## Already done?\nSplit off only work that main does not do yet. Before filing anything, check it against current main: run the test that would prove it, or grep for the feature. Do not file behaviour that already exists. If the whole feature already exists, return no tickets and say so in `blocked`.",
      contextFor("common") ? `\n## Context\n${contextFor("common")}` : "",
    ].join("\n");
    const r = await runAgent(cfg, "foreman", prompt, { ticket: f.id });
    const out = extractJson(r.text);
    if (out?.blocked) {
      setStatus(f, "blocked", `foreman needs an answer: ${out.blocked}`);
      continue;
    }
    const kids = (out?.tickets ?? []).filter((d) => d.title && d.acceptance?.length);
    if (!kids.length) {
      setStatus(f, "blocked", `foreman produced no usable tickets (${r.error ?? "no JSON"})`);
      continue;
    }
    // dependsOn names siblings by their position in this list (their ids don't exist yet) or tickets
    // already in flight by id; anything else is dropped rather than left to hold a ticket forever
    const known = new Set(loadAll().map((t) => t.id));
    const made = [];
    for (const d of kids) {
      const { dependsOn, ...rest } = d;
      made.push(create({ ...rest, kind: d.kind ?? "feature", parent: f.id, priority: f.priority, status: "open" }, "foreman"));
    }
    // a link that would close a loop is skipped: a cycle would hold every ticket in it forever
    const deps = new Map(made.map((t) => [t.id, new Set()]));
    const reaches = (from, to, seen = new Set()) =>
      from === to || (!seen.has(from) && (seen.add(from), [...(deps.get(from) ?? [])].some((n) => reaches(n, to, seen))));
    kids.forEach((d, i) => {
      for (const x of Array.isArray(d.dependsOn) ? d.dependsOn : []) {
        const id = Number.isInteger(x) || /^\d+$/.test(String(x)) ? made[Number(x)]?.id : known.has(x) ? x : null;
        if (id && !reaches(id, made[i].id)) deps.get(made[i].id).add(id);
      }
    });
    for (const t of made) {
      if (!deps.get(t.id).size) continue;
      t.dependsOn = [...deps.get(t.id)];
      save(t);
    }
    setStatus(f, "split", `split into ${kids.length} tickets`);
  }
}

// ---------------------------------------------------------------- working a ticket

let mergeChain = Promise.resolve();
const serialMerge = (fn) => {
  const p = mergeChain.then(fn, fn);
  mergeChain = p.catch(() => {});
  return p;
};

function workerPrompt(cfg, t) {
  return [
    `# Ticket ${t.id}: ${t.title}`,
    `Kind: ${t.kind} · priority ${t.priority} · attempt ${t.attempts + 1} of ${cfg.queue.maxAttempts} · source: ${t.source}`,
    t.area.length
      ? `Area — stay inside: ${t.area.join(", ")}`
      : "Area: not set — keep the change as small as possible.",
    "",
    "## Acceptance criteria",
    t.acceptance.length
      ? t.acceptance.map((a, i) => `${i + 1}. ${a}`).join("\n")
      : "(none given — infer the smallest correct outcome and state it in your summary)",
    `Test budget: ${t.testBudget ?? Math.max(cfg.gate.testBudget, t.acceptance.length + 2)} new test cases.`,
    t.notes ? `\n## Notes\n${t.notes}` : "",
    imagesForPrompt(t),
    t.resume && t.handedBack
      ? `\n## Finished work that could not be merged\nYour worktree already contains this ticket's finished work (\`git log ${cfg.mainBranch}..HEAD\`). Merging it is what failed; the last note above says why. Do not rebuild it, and do not rebase, merge or cherry-pick: the factory rebases it onto ${cfg.mainBranch} after you and has any conflict resolved then. Fix what that note names if it is in the code. If nothing is left to change, change nothing and end with \`"status": "done"\`: the factory merges the work as it is.`
      : t.resume && t.unfinished
      ? `\n## Continuing unfinished work\nYour worktree already contains earlier work on this ticket, from an attempt that was stopped or that the human picked (commit ${t.resume.slice(0, 7)}, rebased onto ${cfg.mainBranch}); \`git diff ${cfg.mainBranch}...HEAD\` shows it. It may never have passed the gate, so check it. Keep it, finish it and fix what the notes above ask for, don't rebuild it. If it is already complete and the gate passes, change nothing and end with \`"status": "done"\`: the factory merges it as it is.`
      : t.resume
      ? `\n## Continuing a rejected attempt\nYour worktree already contains the previous attempt (commit ${t.resume.slice(0, 7)}, rebased onto ${cfg.mainBranch}); \`git log ${cfg.mainBranch}..HEAD\` and \`git diff ${cfg.mainBranch}...HEAD\` show it. Do not rebuild it or bring it in again: fix what the human's rejection above names, on top of it, and keep the rest. The test budget counts the whole branch, earlier tests included.`
      : "",
    t.atlas?.length ? `\n## Atlas pages to check first\n${t.atlas.join(", ")}` : "",
    t.evidence?.length ? `\n## Evidence\n${t.evidence.join("\n")}` : "",
    "\n## Follow-ups\nFile a follow-up only for work that neither main nor your own change does: check first (run the test that would prove it, grep for the feature). Never file one for something this ticket already covers.",
    `\n## Standards\n${cfg.standards.doc}`,
    contextFor("common", "worker", t.kind)
      ? `\n## Context that travels with every ticket\n${contextFor("common", "worker", t.kind)}`
      : "",
    workerRules(cfg.mainBranch), // after the context: it wins where they disagree
  ].join("\n");
}

/** What landed in the ticket's area since it was filed: the likeliest reason its work is already done. */
function movedPrompt(cfg, t) {
  const landed = commitsSince(cfg.mainBranch, t.createdAt, t.area).filter((c) => !c.subject.startsWith(`factory(${t.id}):`));
  if (!landed.length) return "";
  return `\n\n## ${cfg.mainBranch} changed here since this ticket was filed\n${landed.map((c) => `- ${c.sha} ${c.subject}`).join("\n")}\nBefore building anything, check whether these already do what the ticket asks (\`git show <commit>\`, or run the test that would prove it). If they do, change nothing and report it done, naming the commit.`;
}

/**
 * Why `t` must be re-checked against current main before a worker spends a run on it, or null:
 * a human retried it after a worker found nothing left to do, or it is a follow-up whose parent
 * has merged since it was filed (the parent's work may already cover it). Once per retry / merge.
 */
export function recheckReason(t, all) {
  const hist = t.history ?? [];
  const after = (at) => !t.recheckedAt || Date.parse(t.recheckedAt) < Date.parse(at);
  const retry = hist.findLast((h) => /^retry requested/.test(h.note ?? ""));
  if (retry && after(retry.t)) {
    const before = hist.slice(0, hist.indexOf(retry)).findLast((h) => h.status === "blocked" || h.status === "verify");
    if (/^no changes( needed)?: (the worker found nothing left|this ticket already landed)/.test(before?.note ?? "")) return "a human retried it after a worker found nothing left to do";
  }
  const parentId = /^worker:(t-[a-z0-9]+)$/.exec(t.source ?? "")?.[1];
  const parent = parentId && all.find((x) => x.id === parentId);
  if (parent && MERGED_STATUS.includes(parent.status)) {
    const merged = (parent.history ?? []).findLast((h) => MERGED_STATUS.includes(h.status));
    if (merged && Date.parse(merged.t) > Date.parse(t.createdAt) && after(merged.t)) return `it is a follow-up of ${parent.id} ("${parent.title}"), which has merged since it was filed`;
  }
  return null;
}
const MERGED_STATUS = ["verify", "done"];
const SENSOR_FOR = { bug: "sensor-bugs", ux: "sensor-ux", feature: "sensor-ux", health: "sensor-health", garden: "sensor-health", chore: "sensor-health" };

/**
 * Ask the ticket's sensor whether current main already does it, and drop the ticket if so. `claim` is
 * what a worker that just ran reported; without it, this is the check before a worker is sent.
 * @returns {Promise<{ dropped: boolean; note?: string }>} `note`: what the sensor found missing
 */
async function recheck(cfg, t, why, claim) {
  const sensor = t.verifier ?? SENSOR_FOR[t.kind] ?? "sensor-bugs";
  if (overBudget(cfg) || !(cfg.sensors ?? []).includes(sensor)) return { dropped: false };
  log(`${t.id}: re-checking against ${cfg.mainBranch} with ${sensor} (${why})`);
  const prompt = [
    `# Re-check ${t.id}: ${t.title}`,
    `This is not a snapshot round: file nothing and verify nothing else. ${claim ? "Before this ticket is closed" : "Before a worker is sent to this ticket again"}, check whether current ${cfg.mainBranch} (this checkout) already does what it asks: ${why}.`,
    t.area.length ? `Area: ${t.area.join(", ")}` : "",
    `\n## Acceptance criteria\n${t.acceptance.map((a, i) => `${i + 1}. ${a}`).join("\n")}`,
    t.notes ? `\n## Notes\n${t.notes}` : "",
    claim ? `\n## What the worker reported\nA claim to check, not evidence: confirm it yourself.\n${claim}` : "",
    "\nRun the tests that would prove each criterion and read or grep the code. Change no files. Only call it satisfied when every criterion holds. A criterion that can't apply any more also counts, but only if a commit on main deliberately removed or replaced what it is about: name that commit.",
    'Reply with only this JSON: {"satisfied": true | false, "note": "one or two sentences: the evidence, or what is still missing"}',
  ].join("\n");
  const r = await runAgent(cfg, sensor, prompt, { ticket: t.id });
  const out = extractJson(r.text ?? "");
  const fresh = get(t.id);
  fresh.recheckedAt = new Date().toISOString();
  event({ type: "recheck", ticket: t.id, by: sensor, why, satisfied: out?.satisfied ?? null, note: out?.note ?? r.error ?? null });
  if (out?.satisfied === true) {
    setStatus(fresh, "dropped", `already satisfied on ${cfg.mainBranch} (re-checked by ${sensor}): ${String(out.note ?? "").slice(0, 300)}`);
    log(`${t.id}: already satisfied on ${cfg.mainBranch}, dropped`);
    return { dropped: true };
  }
  if (out?.note) fresh.notes = `${fresh.notes ?? ""}\n\nRe-checked by ${sensor} ${claim ? "after a worker found nothing to do" : "before this attempt"}: ${out.note}`.trim();
  save(fresh);
  return { dropped: false, note: out?.note };
}

export async function work(cfg, t) {
  const why = t.kind === "docs" ? null : recheckReason(t, loadAll());
  setStatus(t, "claimed", "picked up");
  if (why && (await recheck(cfg, t, why)).dropped) return;
  t = get(t.id);
  if (t.kind === "docs") {
    const r = await scribeTask(
      cfg,
      `Documentation task ${t.id}: ${t.title}\n\n${t.acceptance.map((a) => `- ${a}`).join("\n")}\n\n${t.notes ?? ""}`,
      t.id,
    );
    setStatus(t, r.ok ? "done" : "open", r.ok ? "scribe finished" : `scribe failed: ${r.error}`);
    return;
  }

  const agent = t.kind === "garden" ? "gardener" : "worker";
  let wt;
  try {
    wt = await createWorktree(cfg, t.id, t.resume);
  } catch (e) {
    // Nothing here needs a human the first times: a leftover folder or a locked file clears by
    // itself, so put the ticket back and try again on a later poll. Block only if it keeps failing.
    t.worktreeFailures = (t.worktreeFailures ?? 0) + 1;
    const giveUp = t.worktreeFailures >= 3;
    if (giveUp) delete t.worktreeFailures;
    log(`${t.id}: could not create worktree (${giveUp ? "blocked" : "will retry"}): ${e.message.split("\n")[0]}`);
    setStatus(t, giveUp ? "blocked" : "open", `could not create worktree: ${e.message}`);
    return;
  }
  delete t.worktreeFailures;
  const startHead = head(wt);
  t.branch = branchOf(t.id);
  save(t);
  log(`${agent} → ${t.id} "${t.title}"`);

  const category = ticketHarness(t);
  log(`${t.id}: ${category} harness`);
  let r = await runAgent(cfg, agent, workerPrompt(cfg, t) + movedPrompt(cfg, t), { cwd: wt, ticket: t.id, category });
  if (stopping && !r.ok) {
    keepWork(cfg, t);
    setStatus(t, "open", "interrupted by shutdown");
    await removeWorktree(cfg, t.id);
    return;
  }
  if (!r.ok && !r.turns && !r.steps && !r.timedOut) {
    // The harness died before the agent took a turn (bad CLI args, missing binary, auth): no work
    // happened, so don't run the gate on an empty worktree and report "changed nothing".
    setStatus(t, "blocked", `worker harness failed to start: ${r.error ?? "unknown error"}`);
    await removeWorktree(cfg, t.id);
    return;
  }
  let out = extractJson(r.text);
  if (needsReportNudge(r, out) && !stopping && !overBudget(cfg)) {
    log(`${t.id}: ${r.provider} worker stopped without a final report: asking once more`);
    const again = await runAgent(cfg, agent, REPORT_NUDGE, { cwd: wt, ticket: t.id, category, resume: r.sessionId });
    if (again.ok) {
      r = again;
      out = extractJson(r.text);
    }
  }
  if (out?.followups?.length) propose(out.followups, `worker:${t.id}`, cfg);
  if (out?.status === "blocked") {
    const reason = out.blockedReason ?? out.summary ?? "worker blocked";
    const kept = keepWork(cfg, t);
    await removeWorktree(cfg, t.id);
    if (worthConfirming(t, { said: reason, landed: landedCommit(t.id, cfg.mainBranch), blocked: true }))
      if ((await recheck(cfg, t, "a worker reported that main already has it", reason)).dropped) return;
    setStatus(get(t.id), "blocked", kept ? `${reason}\nIts work so far is kept (${kept.slice(0, 7)}); a retry continues from it.` : reason);
    return;
  }

  // gate, with the worker fixing its own failures on the same session (context stays warm)
  let gate = await runGate(cfg, wt, { ticket: t, protect: true });
  for (let i = 0; !gate.ok && i < cfg.gate.retries && r.sessionId && !overBudget(cfg); i++) {
    log(`${t.id}: gate failed (${gate.failures.map((f) => f.check).join(", ")}), retry ${i + 1}`);
    r = await runAgent(
      cfg,
      agent,
      `The factory gate failed. Fix every failure, run \`bun foundary gate\` until it passes, then reply with the same final JSON.\n\n${formatGate(gate)}`,
      {
        cwd: wt,
        ticket: t.id,
        category,
        resume: r.sessionId,
      },
    );
    out = extractJson(r.text) ?? out;
    gate = await runGate(cfg, wt, { ticket: t, protect: true });
  }

  if (!gate.ok) {
    // remove first: once the ticket is open again it can be picked up, and would share this folder
    await removeWorktree(cfg, t.id);
    const fresh = get(t.id);
    fresh.attempts++;
    fresh.notes =
      `${fresh.notes ?? ""}\n\nPrevious attempt failed the gate:\n${formatGate(gate).slice(0, 1500)}`.trim();
    setStatus(fresh, fresh.attempts >= cfg.queue.maxAttempts ? "failed" : "open", "gate failed");
    return;
  }
  const fresh = get(t.id);

  const summary = out?.summary ?? "";
  // no diff to commit, and the worker didn't commit anything itself either: say why, never just "nothing".
  // Finished work that only failed to merge is different: it is on the branch, so go on and merge it.
  const nothingNew = !commitAll(wt, `factory(${t.id}): ${t.title}\n\n${summary}`) && head(wt) === startHead;
  if (nothingNew && !((t.handedBack || t.unfinished) && r.ok && aheadOfMain(wt, cfg.mainBranch))) {
    const landed = landedCommit(t.id, cfg.mainBranch);
    const why = explainNoChange(t, { landed, out, run: r });
    event({ type: "no_change", ticket: t.id, cause: why.code, turns: r.turns ?? 0 });
    log(`${t.id}: no changes (${why.code})`);
    await removeWorktree(cfg, t.id); // before the status: see above
    let missing;
    if (why.code === "already-satisfied" && worthConfirming(t, { said: summary, landed })) {
      const checked = await recheck(cfg, t, "a worker found nothing left to do", summary);
      if (checked.dropped) return;
      missing = checked.note;
    }
    setStatus(get(t.id), why.status, missing ? `${why.note} The re-check disagreed: ${missing}` : why.note);
    return;
  }
  fresh.notes = `${fresh.notes ?? ""}\n\nWorker summary: ${summary}`.trim();
  delete fresh.resume; // the branch now carries the earlier attempt and this one
  delete fresh.handedBack;
  delete fresh.unfinished;
  save(fresh);

  if (cfg.mergeMode === "review") {
    setStatus(fresh, "review", `ready on branch ${fresh.branch}`);
    await removeWorktree(cfg, t.id);
    return;
  }
  await serialMerge(() => autoMerge(cfg, fresh, wt));
}

// Merging a finished ticket: rebase onto main, re-gate, fast-forward. Each of those can fail because
// main moved, so the factory fixes what it can before handing the ticket back: a worker resolves rebase
// conflicts (the factory drives git, the worker only edits files), a worker fixes a gate that broke on
// the new main, and a fast-forward that lost a race with another merge simply rebases again.

const MERGE_ROUNDS = 3; // rebase → gate → fast-forward, again if main moved meanwhile
const MAX_STOPS = 12; // conflicting commits one rebase may stop on

const agentFor = (t) => (t.kind === "garden" ? "gardener" : "worker");

function conflictPrompt(cfg, t, files) {
  return [
    workerPrompt(cfg, t),
    `\n## Your task now: resolve a rebase conflict`,
    `This ticket's work is finished and passed the gate. It is being rebased onto ${cfg.mainBranch}, which has moved, and git stopped with conflicts in:`,
    files.map((f) => `- ${f}`).join("\n"),
    `\nResolve every conflict in those files: keep what ${cfg.mainBranch} changed AND what this ticket changed, merged by intent (if both sides renamed or moved something, follow ${cfg.mainBranch}'s structure and re-apply this ticket's change on it). Remove every \`<<<<<<<\`, \`=======\` and \`>>>>>>>\` line. You may also fix other files the merge breaks.`,
    `\`git diff\`, \`git log\` and \`git show\` show both sides (\`git log --oneline -5 ${cfg.mainBranch}\`). Do NOT run git commands that change state (add, commit, rebase, checkout, stash): the factory continues the rebase after you.`,
    `Don't run the full test suite; run only the test files covering the conflicted code. Reply with the final JSON when done.`,
  ].join("\n");
}

/** Rebase onto main, asking a worker to resolve each conflicting commit. Aborts and reports on failure. */
async function rebaseWithFixes(cfg, t, wt) {
  let r = await gitAsync(["rebase", cfg.mainBranch], wt);
  let resolved = 0;
  for (let i = 0; i < MAX_STOPS; i++) {
    if (!rebasing(wt)) {
      if (r.code === 0) return { ok: true, resolved };
      return { ok: false, why: (r.err || r.out).trim().split("\n")[0] || "rebase failed" };
    }
    const files = conflictedFiles(wt);
    if (files.length) {
      if (overBudget(cfg)) return abortRebase(wt, "daily budget reached before the conflict could be resolved");
      log(`${t.id}: rebase conflict in ${files.join(", ")}: a ${agentFor(t)} is resolving it`);
      const a = await runAgent(cfg, agentFor(t), conflictPrompt(cfg, t, files), { cwd: wt, ticket: t.id, category: categoryFor(agentFor(t), t) });
      const left = filesWithMarkers(wt, files);
      if (!a.ok || left.length)
        return abortRebase(wt, a.ok ? `conflict markers left in ${left.join(", ")}` : `resolving agent failed: ${a.error}`, files);
      resolved++;
    }
    r = stepRebase(wt);
  }
  return abortRebase(wt, `rebase stopped more than ${MAX_STOPS} times`);
}

function abortRebase(wt, why, files = []) {
  git(["rebase", "--abort"], wt);
  return { ok: false, why, files };
}

/**
 * Run the gate; on failure let a worker fix it in place and commit, up to cfg.gate.retries times.
 * A worker that says it is blocked ends that (`blocked`: its reason): asking again gets the same answer.
 */
async function gateWithFixes(cfg, t, wt) {
  let g = await runGate(cfg, wt, { ticket: t, protect: true });
  let session;
  for (let i = 0; !g.ok && i < cfg.gate.retries && !overBudget(cfg); i++) {
    log(`${t.id}: gate failed after rebase (${g.failures.map((f) => f.check).join(", ")}), fix ${i + 1}`);
    const ask = `The factory gate failed after this branch was rebased onto ${cfg.mainBranch} (main changed under it). Fix every failure on top of the current code, run \`bun foundary gate\` until it passes, then reply with the final JSON.\n\n${formatGate(g)}`;
    const a = await runAgent(cfg, agentFor(t), session ? ask : `${workerPrompt(cfg, t)}\n\n## Your task now\n${ask}`, {
      cwd: wt,
      ticket: t.id,
      category: categoryFor(agentFor(t), t),
      resume: session,
    });
    session = a.sessionId ?? session;
    commitAll(wt, `factory(${t.id}): fix gate after rebasing onto ${cfg.mainBranch}`);
    g = await runGate(cfg, wt, { ticket: t, protect: true });
    const said = extractJson(a.text);
    if (!g.ok && said?.status === "blocked") return { ...g, blocked: said.blockedReason ?? said.summary ?? "worker blocked" };
  }
  // what the gate's own fixer changed must be on the branch, or it would be left out of the merge
  if (g.ok) commitAll(wt, `factory(${t.id}): lint fixes after rebasing onto ${cfg.mainBranch}`);
  return g;
}

/**
 * Hand a ticket back as open (or failed), keeping its branch so the next attempt builds on it. With
 * `blocked` (a worker's question) it goes to the human instead.
 */
async function giveBack(cfg, t, wt, tip, note, why, blocked) {
  await removeWorktree(cfg, t.id); // first: an open ticket can be picked up at once, into the same folder
  t.attempts++;
  t.resume = tip;
  t.handedBack = true; // finished work: see work() and workerPrompt()
  t.notes = `${t.notes ?? ""}\n\n${note}`.trim();
  if (blocked) setStatus(t, "blocked", blocked);
  else setStatus(t, t.attempts >= cfg.queue.maxAttempts ? "failed" : "open", why);
}

async function autoMerge(cfg, t, wt) {
  for (let round = 1; round <= MERGE_ROUNDS; round++) {
    const before = head(wt);
    const rb = await rebaseWithFixes(cfg, t, wt);
    if (!rb.ok) {
      await giveBack(
        cfg,
        t,
        wt,
        before,
        `Rebasing onto ${cfg.mainBranch} failed and could not be fixed automatically (${rb.why})${rb.files?.length ? `; conflicts in ${rb.files.join(", ")}` : ""}.`,
        `merge conflict with ${cfg.mainBranch}, not auto-resolved: ${rb.why}`,
      );
      return;
    }
    if (rb.resolved) log(`${t.id}: resolved ${rb.resolved} conflicting commit${rb.resolved === 1 ? "" : "s"}`);
    if (head(wt) !== before) {
      if (depsChanged(wt, before)) {
        // main brought new dependencies: without them the gate fails on code that is fine
        log(`${t.id}: dependencies changed on ${cfg.mainBranch}, installing them`);
        try {
          await setupWorktree(cfg, wt);
        } catch (e) {
          const first = e.message.split("\n")[0];
          await giveBack(cfg, t, wt, head(wt), `Installing dependencies after rebasing onto ${cfg.mainBranch} failed:\n${e.message.slice(0, 1500)}`, `setup failed after rebase: ${first}`);
          return;
        }
      }
      const g = await gateWithFixes(cfg, t, wt);
      if (!g.ok) {
        await giveBack(
          cfg,
          t,
          wt,
          head(wt),
          `The gate failed after rebasing onto ${cfg.mainBranch}, and automatic fixes didn't clear it:\n${formatGate(g).slice(0, 1500)}`,
          `gate failed after rebase: ${g.failures.map((f) => f.check).join(", ")}`,
          g.blocked,
        );
        return;
      }
    }
    const ff = fastForwardMain(cfg, t.branch);
    if (ff.ok) {
      delete t.resume;
      // the ticket's status first: once main has its work, nothing after this may send it back to open
      setStatus(t, "verify", `merged${rb.resolved ? " (rebase conflicts resolved automatically)" : ""}; waiting for next snapshot`);
      event({ type: "merge", ticket: t.id, by: "factory", rounds: round, resolved: rb.resolved });
      bumpMerged();
      log(`${t.id} merged`);
      await removeWorktree(cfg, t.id);
      git(["branch", "-D", t.branch]);
      return;
    }
    // main moved while the gate ran (another merge won the race): rebase again
    if (!behindMain(wt, cfg.mainBranch)) {
      await removeWorktree(cfg, t.id);
      setStatus(t, "review", `auto-merge failed (${ff.why}); left on ${t.branch}`);
      return;
    }
    log(`${t.id}: ${cfg.mainBranch} moved during the merge, rebasing again (round ${round + 1})`);
  }
  await removeWorktree(cfg, t.id);
  setStatus(t, "review", `${cfg.mainBranch} kept moving during ${MERGE_ROUNDS} merge attempts; left on ${t.branch}, accept again`);
}

// ---------------------------------------------------------------- human review

/** Merge a reviewed ticket. Its checkout is made only when its turn comes, so accepting several doesn't install them all at once. */
export async function accept(cfg, { id }) {
  await serialMerge(async () => {
    // read here, not when it was accepted: it may have been rejected, dropped or merged while it waited
    const t = get(id);
    if (t?.status !== "review" || !t.branch) throw new Error(`${id} is not waiting for review`);
    const wt = join(worktreesDir(cfg), t.id);
    if (existsSync(wt)) await removeWorktree(cfg, t.id);
    const r = await gitAsync(["worktree", "add", wt, t.branch]);
    if (r.code !== 0) throw new Error(`could not check out ${t.branch}: ${r.err}`);
    try {
      // the gate re-runs here if main has moved; it needs dependencies like any worker worktree
      await setupWorktree(cfg, wt);
    } catch (e) {
      await removeWorktree(cfg, t.id);
      throw e;
    }
    await autoMerge(cfg, t, wt);
  });
}

/**
 * Send reviewed work back. By default the branch is kept and the next attempt starts from it, so the
 * worker fixes what the human named instead of rebuilding the ticket. `fresh` throws the attempt away
 * and the next one starts from main.
 */
export function reject(cfg, t, reason, opts = {}) {
  event({ type: "human_reject", ticket: t.id, reason, fresh: !!opts.fresh });
  const tip = t.branch ? git(["rev-parse", "--verify", "--quiet", t.branch]).out.trim() : "";
  delete t.handedBack; // the human wants changes: no longer just a merge to finish
  delete t.unfinished;
  if (opts.fresh || !tip) {
    if (t.branch) git(["branch", "-D", t.branch]);
    delete t.resume;
  } else {
    t.resume = tip;
  }
  t.attempts++;
  t.notes = `${t.notes ?? ""}\n\nHuman rejected the previous attempt${t.resume ? " (kept: the next attempt starts from it)" : " (discarded: start from main)"}: ${reason}`.trim();
  setStatus(t, t.attempts >= cfg.queue.maxAttempts ? "failed" : "open", `rejected: ${reason}`);
}

// ---------------------------------------------------------------- monitor

/** `opts.force`: a human asked for this run, so the agent runs even when nothing new shows up. */
export async function monitor(cfg, opts = {}) {
  const s = loadState();
  const report = buildReport(cfg, { since: s.lastMonitorAt });
  const path = saveReport(report);
  log(`report → ${path}`);
  s.lastMonitorAt = new Date().toISOString();
  s.completedSinceMonitor = 0;
  saveState(s);

  const actionable =
    report.repeats.some((c) => !c.promoted) ||
    report.asks.failedQuestions.length ||
    report.gate.newFailures ||
    (report.outcomes.survivalRate ?? 1) < 0.8;
  if (opts.agent === false || (!actionable && !opts.force) || overBudget(cfg)) return path;

  // what the human has already been told: the monitor shouldn't raise it again, in the same words or new ones
  const past = pastProposals();
  const already = past.length ? `\n\n## Already proposed to the human (do not propose these again, reworded or not)\n\n${past.map((p) => `- ${p}`).join("\n")}\n` : "";
  const r = await runAgent(
    cfg,
    "monitor",
    `Report file: ${path}\nRaw data: ${path.replace(/\.md$/, ".json")}\n\n${reportMarkdown(report)}${already}`,
    { ticket: "monitor" },
  );
  const out = extractJson(r.text);
  if (!out) return path;
  for (const p of out.promotions ?? [])
    appendFileSync(promotionsPath(), `${JSON.stringify({ t: new Date().toISOString(), ...p })}\n`);
  if (out.tickets?.length) propose(out.tickets, "monitor", cfg);
  const proposals = freshProposals(out.proposals, past);
  if (proposals.length) {
    appendFileSync(path, `\n## Proposals for you (from the monitor)\n\n${proposals.map((p) => `- ${p}`).join("\n")}\n`);
    const t = new Date().toISOString();
    appendFileSync(proposalsPath(), proposals.map((text) => `${JSON.stringify({ t, text })}\n`).join(""));
  }
  if (cfg.mergeMode === "auto") {
    git(["add", CONTEXT_DIR]);
    git(["commit", "--no-verify", "-m", "factory: monitor promoted context", "--", CONTEXT_DIR]);
  }
  return path;
}

// ---------------------------------------------------------------- the loop

/**
 * Would a timed round only repeat the last one? True when the checkout is still at the last snapshot's
 * commit and no merged ticket is waiting to be verified.
 */
export function nothingToSense(tickets = loadAll()) {
  return latestSnapshot()?.commit === head() && !tickets.some((t) => t.status === "verify");
}

export function snapshotDue(cfg) {
  if (cfg.snapshot.auto === false) return false; // manual sensing: only `bun foundary sense` starts a round
  const s = loadState();
  if (!s.lastSnapshotAt || !latestSnapshot()) return true;
  if (s.mergedSinceSnapshot >= cfg.snapshot.everyMerged) return true;
  const minutes = (Date.now() - Date.parse(s.lastSnapshotAt)) / 60_000;
  if (minutes < cfg.snapshot.everyMinutes) return false;
  const all = loadAll();
  if (nothingToSense(all)) return false;
  const open = all.filter((t) => t.status === "open").length;
  const verifying = all.some((t) => t.status === "verify");
  return verifying || open < cfg.queue.maxOpen / 2;
}

/** Ask the running loop for a monitor run (the UI's "Run monitor"); it starts on the next poll. */
export const requestMonitor = () => writeFileSync(flag("MONITOR"), "");

function monitorDue(cfg) {
  const s = loadState();
  if (s.completedSinceMonitor >= cfg.monitor.everyCompleted) return true;
  return (
    !!s.lastMonitorAt &&
    Date.now() - Date.parse(s.lastMonitorAt) > 86_400_000 &&
    readEvents(1).some((e) => e.type === "agent_run")
  );
}

export async function loop(cfg, opts = {}) {
  const pidFile = flag("loop.pid");
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, "utf8"));
    try {
      process.kill(pid, 0);
      throw new Error(`the factory is already running (pid ${pid})`);
    } catch (e) {
      if (e.message.startsWith("the factory")) throw e;
    }
  }
  writeFileSync(pidFile, String(process.pid));
  rmSync(flag("STOP"), { force: true });
  const cleanup = () => rmSync(pidFile, { force: true });
  process.on("exit", cleanup);
  process.on("SIGINT", () => {
    if (stopping) process.exit(130);
    stopping = true;
    log("stopping: no new work; waiting for running tickets (Ctrl-C again to quit now)");
  });

  await sync(cfg, { releaseClaims: true });
  const active = new Map();
  let sensing = null;
  let monitoring = null;
  let budgetLogged = false;
  let holding = false;
  const saved = writeSavedSettings(cfg);
  if (saved.length) log(`saved to ${basename(settingsPath())}: ${saved.join(", ")}`);
  log(`factory running · ${cfg.workers} workers · ${cfg.mergeMode} mode`);
  const agentsDir = cfg.harness.agentsDir ?? ".agents/agents";
  if (existsSync(join(repoRoot(), agentsDir, "worker.md")) && git(["cat-file", "-e", `${cfg.mainBranch}:${agentsDir}/worker.md`]).code !== 0)
    log(`${agentsDir} is not committed on ${cfg.mainBranch}: worktrees won't have the agent files, so commit them`);

  // Everything that starts new agent work. Skipped while too much is waiting on the human.
  async function startNewWork() {
    if (!sensing && snapshotDue(cfg))
      sensing = sense(cfg)
        .catch((e) => log(`sense failed: ${e.message}`))
        .finally(() => (sensing = null));
    if (opts.once && sensing) await sensing;
    if (cfg.roadmap.auto && cfg.roadmap.file) {
      try {
        const r = importRoadmap(cfg, resolveRoadmapFile(cfg), { keep: cfg.roadmap.keep });
        for (const a of r.added) log(`roadmap → ${a.ticket?.id} "${a.item.title}"`);
      } catch (e) {
        log(`roadmap import failed: ${e.message}`);
      }
    }
    await triage(cfg).catch((e) => log(`triage failed: ${e.message}`));
    while (active.size < cfg.workers && !interjections(cfg).holding) {
      const t = nextTicket(cfg);
      if (!t) break;
      const p = work(cfg, t)
        .catch((e) => {
          log(`${t.id} crashed: ${e.message}`);
          const fresh = get(t.id);
          if (fresh && fresh.status === "claimed") {
            // a crash after the fast-forward must not queue finished work again
            const first = e.message.split("\n")[0];
            const landed = landedCommit(t.id, cfg.mainBranch);
            event({ type: "crash", ticket: t.id, error: first, landed: !!landed });
            if (landed) setStatus(fresh, "verify", `merged as ${landed.sha}, then the loop crashed (${first}); waiting for next snapshot`);
            else setStatus(fresh, "open", `crashed: ${e.message}`);
          }
        })
        .finally(() => active.delete(t.id));
      active.set(t.id, p);
    }
  }

  for (;;) {
    if (refreshSettings(cfg)) log(`settings changed · ${cfg.workers} workers · ${cfg.mergeMode} mode · hold at ${cfg.queue.maxInterjections || "never"}`);
    if (existsSync(flag("STOP"))) stopping = true;
    const paused = existsSync(flag("PAUSED"));
    await sync(cfg);

    if (!stopping && !paused) {
      // too much is waiting on the human: start nothing new (sensing, triage, tickets) until some is cleared
      const hold = interjections(cfg);
      if (hold.holding !== holding)
        log(
          hold.holding
            ? `holding: ${hold.n} tickets need you (limit ${hold.max}) — no new work until you clear some`
            : `resuming: ${hold.n} tickets need you (limit ${hold.max || "off"})`,
        );
      holding = hold.holding;
      if (overBudget(cfg)) {
        if (!budgetLogged) log(`daily budget of $${cfg.budget.dailyUsd} reached — waiting for tomorrow`);
        budgetLogged = true;
      } else {
        budgetLogged = false;
        if (!holding) await startNewWork();
        if (cfg.mergeMode === "auto" && active.size === 0 && scribeAhead(cfg))
          if (mergeScribe(cfg)) log("merged scribe atlas/docs");
        // in the background, like sensing: workers keep going while the monitor reads the report
        const asked = existsSync(flag("MONITOR"));
        if (!monitoring && (asked || monitorDue(cfg))) {
          rmSync(flag("MONITOR"), { force: true });
          if (asked) log("monitor requested by a human");
          monitoring = monitor(cfg, { force: asked })
            .catch((e) => log(`monitor failed: ${e.message}`))
            .finally(() => (monitoring = null));
        }
      }
    }

    if (opts.once) {
      await Promise.all([...active.values(), sensing]);
      // tickets merged in this cycle: let the monitor see them before the cycle ends
      if (!monitoring && !overBudget(cfg) && monitorDue(cfg))
        monitoring = monitor(cfg).catch((e) => log(`monitor failed: ${e.message}`));
      await monitoring;
      if (cfg.mergeMode === "auto" && scribeAhead(cfg)) mergeScribe(cfg);
      break;
    }
    if (stopping && active.size === 0 && !sensing && !monitoring) break;
    await Promise.race([sleep(cfg.pollMs), ...active.values()]);
  }
  log("factory stopped");
  cleanup();
}

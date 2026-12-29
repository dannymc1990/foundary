// A worker run that leaves the worktree exactly as it found it. "Changed nothing" on its own tells the
// human nothing, so work out why from what we know (the ticket already landed on main, the worker's own
// final report, how its run ended) and say that instead. Each cause has a stable code so the
// Improvements page can group repeats and suggest a change to the factory.

const clip = (s, n) => {
  const one = String(s ?? "").replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** Causes of a no-change run, most specific first. `match` runs on the worker's summary or last words. */
export const NO_CHANGE = {
  "already-merged": { label: "already merged" },
  "tool-refused": { label: "a tool was refused", match: /\b(was refused|were refused|got refused|refused (the|this|my)|permission (was )?denied|without permission|lacks? permission|not (allowed|permitted) to run|needs? (your )?approval|approval I don't have)/i },
  "already-satisfied": {
    label: "nothing left to do",
    match: /\b(already (passes|passing|done|in place|exists?|implemented|fixed|satisf|merged|holds?|correct)|no (code )?changes? (were |was )?(needed|required|made)|made no (code )?changes|changed nothing|nothing to (change|fix|do))/i,
  },
  "run-failed": { label: "the run failed" },
  "no-report": { label: "no final report" },
  "no-diff": { label: "no file changes" },
};

/**
 * Should the factory ask a worker once more for its final report? agy workers sometimes stop after a
 * tool error (git can't reach the main repo from their sandbox) with neither the report nor the work
 * done. One nudge on the same conversation is cheaper than a lost run. Other harnesses don't do this.
 * @param {{ ok?: boolean; provider?: string; sessionId?: string }} run the worker's run
 * @param {any} out the JSON extracted from its final message, if any
 */
export const needsReportNudge = (run, out) => !out && !!run?.ok && run.provider === "agy" && !!run.sessionId;

export const REPORT_NUDGE = [
  "You stopped without the final JSON report, so the factory can't use this run.",
  "If the ticket's work isn't finished, finish it now. A failed `git` command doesn't matter: the factory diffs your worktree itself, so ignore git errors and use the file tools.",
  "Then end with the final JSON block from your instructions. If you truly can't go on, end with `\"status\": \"blocked\"` and the reason.",
].join("\n");

const ON_MAIN = /\b(main already (has|contains|includes|does)|already (been )?(fixed|merged|landed|done|implemented|resolved|on|in) (\w+ )?main)\b/i;

/**
 * Should the ticket's sensor confirm that main already does this ticket, so it can be dropped without
 * asking the human? `said` is the worker's claim. Matching it loosely is safe: it only decides who
 * checks, and the sensor has to find the evidence itself. Never for a ticket the human wrote (they
 * should hear that nothing was done), nor one whose own work landed and was sent back since (someone
 * already judged main not good enough).
 * @param {{ source?: string }} t
 * @param {{ said?: string | null; landed?: object | null; blocked?: boolean }} facts `blocked`: the worker ended as blocked, so only an explicit "main already has this" counts
 */
export function worthConfirming(t, { said, landed = null, blocked = false }) {
  if (!said || landed || t.source === "human") return false;
  if (NO_CHANGE["tool-refused"].match.test(said)) return false;
  return ON_MAIN.test(said) || (!blocked && NO_CHANGE["already-satisfied"].match.test(said));
}

/**
 * Explain a run with an empty diff.
 * @param {{ id: string; history?: { t: string; status: string; note?: string }[] }} t the ticket
 * @param {{ landed?: { sha: string; at: string; subject: string } | null; out?: any; run?: { ok?: boolean; turns?: number; error?: string; text?: string } }} facts
 * @returns {{ code: keyof typeof NO_CHANGE; status: "verify" | "blocked"; note: string }}
 */
export function explainNoChange(t, { landed = null, out = null, run = {} } = {}) {
  const turns = run.turns ? ` after ${run.turns} turn${run.turns === 1 ? "" : "s"}` : "";
  // Landed, and nobody sent it back since (a human retry, a failed verification): the loop lost track
  // of a finished merge and picked it up again. A ticket reopened after landing is real new work.
  const since = Date.parse(landed?.at ?? "");
  const reopened = (t.history ?? []).some((h) => Date.parse(h.t) > since && h.status === "open" && !/^(crashed|released|interrupted)\b/.test(h.note ?? ""));
  if (landed && !reopened)
    return {
      code: "already-merged",
      status: "verify",
      note: `no changes needed: this ticket already landed on main as ${landed.sha} (an earlier attempt merged, then the ticket was picked up again); waiting for next snapshot`,
    };
  const said = clip(out?.summary ?? "", 400);
  if (said) {
    const code = NO_CHANGE["tool-refused"].match.test(said) ? "tool-refused" : NO_CHANGE["already-satisfied"].match.test(said) ? "already-satisfied" : "no-diff";
    const lead = {
      "tool-refused": "no changes: the worker was refused a tool it needed",
      "already-satisfied": "no changes: the worker found nothing left to do",
      "no-diff": "no changes: the worker finished with no file changes",
    }[code];
    const ask = code === "already-satisfied" ? " Check it and mark it done (or drop it), or retry with what is still missing." : "";
    const earlier = landed ? ` Its earlier work is already on main as ${landed.sha}.` : "";
    return { code, status: "blocked", note: `${lead}${turns}. It reported: “${said}”${earlier}${ask}` };
  }
  if (run.ok === false)
    return { code: "run-failed", status: "blocked", note: `no changes: the worker run failed${turns} (${clip(run.error ?? "unknown error", 200)}) before changing any file` };
  const last = clip((run.text ?? "").split("\n").filter((l) => l.trim()).slice(-3).join(" "), 300);
  if (last && NO_CHANGE["tool-refused"].match.test(last))
    return { code: "tool-refused", status: "blocked", note: `no changes: the worker was refused a tool it needed${turns} and gave no final report. Its last words: “${last}”` };
  return {
    code: "no-report",
    status: "blocked",
    note: last
      ? `no changes: the worker stopped${turns} without a final report or any file change. Its last words: “${last}”`
      : `no changes: the worker stopped${turns} without a final report, any output or any file change`,
  };
}

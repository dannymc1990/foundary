// Improvements: what keeps going wrong in the factory, and the change to the factory that would stop it.
// Plain code over the ticket histories and the event log: every failure, block, crash and no-change run
// is classified by cause, repeats are grouped, and each group carries a suggested fix. The human
// dismisses a suggestion once handled, and it stays dismissed: a suggestion already raised is never
// raised again, even if the problem recurs (its count and activity still update on its page).
// The monitor's proposals are listed with them, as rule "proposal", and are dismissed the same way.
import { join } from "node:path";
import { readJson, stateDir, writeJson } from "./util";

const WINDOW_DAYS = 30;
const storePath = () => join(stateDir(), "improvements.json");

/** Strip what differs between two occurrences of the same problem: paths, ids, hashes, numbers. */
export function normalize(msg) {
  return String(msg ?? "")
    .split("\n")[0]
    .replace(/'[^']*[\\/][^']*'|"[^"]*[\\/][^"]*"/g, "<path>")
    .replace(/[A-Za-z]:\\[^\s'"]+|(?:\/[\w.-]+){2,}/g, "<path>")
    .replace(/\bt-[a-z0-9]+\b/g, "<ticket>")
    .replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
    .replace(/\d+(\.\d+)?/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

const hash = (s) => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
};

// ---------------------------------------------------------------- what each cause means, and the fix

const NO_CHANGE_FIX = {
  "already-merged": {
    title: "Finished tickets were picked up again after their merge had landed",
    fix: "The loop lost track of a merge: something crashed after the fast-forward (on Windows usually a locked .foundary file, EPERM on rename) and the ticket went back to open. Post-merge bookkeeping now sets verify first and retries locked renames; if this keeps happening, exclude .foundary from antivirus real-time scanning and look in the loop log for what failed right after “merged”.",
  },
  "already-satisfied": {
    title: "Workers were given tickets that were already done",
    fix: "Another ticket or a commit of yours did the work first. The factory shows workers what landed in the area since the ticket was filed, and drops the ticket once its sensor confirms main has it. What still blocks is a ticket you wrote, or one the sensor disagreed on or couldn't check: read its note, then drop it or retry it with what is missing. If one sensor files most of them, tighten its .agents/context file.",
  },
  "tool-refused": {
    title: "Workers were refused a tool or command they needed",
    fix: "The worker harness doesn't allow a command the ticket needs. Allow it in the worker's permissions (.claude/settings.json or the provider's allowed tools in foundary.config.js), or put the allowed way to do it (e.g. one command per call) in .agents/context/common.md so workers stop trying the refused form.",
  },
  "run-failed": {
    title: "Worker runs failed before changing anything",
    fix: "The agent run errored out (harness crash, timeout, auth). Check the run log for the error, and the provider's CLI arguments and auth in foundary.config.js; consider a turn or time budget raise if runs are cut off.",
  },
  "no-report": {
    title: "Workers stopped without a final report or any change",
    fix: "The worker ended without the final JSON the factory needs. Check its run log for where it stopped (turn limit, context exhausted, a question it couldn't ask). Raise the turn budget, split the ticket smaller, or make the worker prompt's final-report instruction stronger.",
  },
  "no-diff": {
    title: "Workers reported success but left no file changes",
    fix: "The worker believed it changed something that never reached the worktree: edits outside it (the main checkout or an absolute path), to git-ignored files, or reverted by a tool. Remind workers in .agents/context/common.md to edit only inside their worktree, and check the run log for the paths it wrote.",
  },
  unexplained: {
    title: "Workers finished without changing anything",
    fix: "Recorded before the factory explained no-change runs. Read the worker's final message in the ticket's run log: usually the work was already done (file a check before retrying) or it was refused a tool (allow it in the worker harness).",
  },
};

/** Ticket history notes → cause. Returns null for notes that aren't a problem. */
function classifyNote(note, ctx) {
  let m;
  if (/changed nothing/.test(note)) return { rule: "no-change", sub: ctx.legacyCause(), detail: note };
  if ((m = note.match(/^no changes needed: this ticket already landed/))) return { rule: "no-change", sub: "already-merged", detail: note };
  if ((m = note.match(/^no changes: the worker (found nothing left|was refused|run failed|stopped|finished with no file)/))) {
    const sub = { "found nothing left": "already-satisfied", "was refused": "tool-refused", "run failed": "run-failed", stopped: "no-report", "finished with no file": "no-diff" }[m[1]];
    return { rule: "no-change", sub, detail: note };
  }
  if ((m = note.match(/^merged as \w+, then the loop crashed \((.*)\)/))) return { rule: "crash", sub: normalize(m[1]), detail: m[1] };
  if ((m = note.match(/^crashed: (.*)/s))) return { rule: "crash", sub: normalize(m[1]), detail: m[1].split("\n")[0] };
  if ((m = note.match(/^could not create worktree: (.*)/s))) return { rule: "worktree", sub: "", detail: m[1].split("\n")[0] };
  if ((m = note.match(/^gate failed after rebase: (.*)/))) return { rule: "rebase-gate", sub: m[1], detail: note };
  if (/^merge conflict with main/.test(note)) return { rule: "merge-conflict", sub: "", detail: note.split("\n")[0] };
  if (/could not run \(no dependencies/.test(note)) return { rule: "no-deps", sub: "", detail: note };
  if ((m = note.match(/^worker harness failed to start: (.*)/s))) return { rule: "harness-start", sub: normalize(m[1]).slice(0, 60), detail: m[1].split("\n")[0] };
  return null;
}

const GATE_FIX = {
  tests: "Look at whether the failing tests are in the tickets' own areas. If not, they are flaky or slow: timeouts already get a second run, so raise --timeout in tests.cmd, lower the worker count, or file a ticket for the test. If they are, put what workers keep getting wrong into .agents/context/common.md.",
  lint: "The gate already applies the linter's own safe fixes (standards.fileFix), so these need a person or an agent to change code. Put the rule into .agents/context/common.md, or relax it if it isn't worth the runs.",
  typecheck: "“Cannot find module” (TS2307) for a package means the worktree lacks a dependency: check that worktreeSetup installs it. For real type errors, put the pattern workers keep getting wrong into .agents/context/common.md.",
};

const RULES = {
  "no-change": { min: 1, title: (g) => NO_CHANGE_FIX[g.sub]?.title ?? NO_CHANGE_FIX.unexplained.title, fix: (g) => NO_CHANGE_FIX[g.sub]?.fix ?? NO_CHANGE_FIX.unexplained.fix },
  crash: {
    min: 1,
    title: (g) => `The loop crashed while working a ticket: ${g.detail}`,
    fix: (g) =>
      /EPERM|EBUSY|EACCES/.test(g.detail)
        ? "A file in .foundary was locked when the loop wrote it (Windows: the dashboard, an indexer or antivirus holding it open). Writes now retry for a moment; if it persists, exclude .foundary from real-time scanning, and make the failing step recover instead of throwing."
        : "An exception escaped the worker pipeline and the ticket was requeued. Find the stack in the loop log, and make that step catch and record its failure (block with a reason) instead of crashing the run.",
  },
  worktree: {
    min: 2,
    title: () => "Creating a worker's worktree keeps failing",
    fix: () => "Leftover worktree folders or locked files block new ones. Run `git worktree prune`, clear .foundary/worktrees of stale folders, and check the worktree setup step (dependency install) in foundary.config.js runs cleanly on its own.",
  },
  "rebase-gate": {
    min: 2,
    title: (g) => `The gate fails after rebasing onto main (${g.sub})`,
    fix: (g) =>
      /lint/.test(g.sub)
        ? "Parallel merges keep breaking each other's lint, in ways the linter can't fix itself (the gate already tries standards.fileFix). Check that standards.fileFix is set, and that ticket areas are declared tightly enough that overlapping tickets don't run at once."
        : "Main moves under tickets that touch the same code. New dependencies are installed after a rebase, so “cannot find module” here means worktreeSetup in foundary.config.js doesn't install what main added. Otherwise declare ticket areas more precisely so overlapping tickets are serialised, or lower the worker count for busy areas.",
  },
  "merge-conflict": {
    min: 2,
    title: () => "Finished work keeps conflicting with main",
    fix: () => "A worker is asked to resolve each conflict, so these are the ones it couldn't: the ticket's note says whether the run failed or left conflict markers. To have fewer, stop tickets that touch the same files running in parallel. Have the foreman give each ticket a precise area (the files it will change) so the dispatcher keeps conflicting tickets apart, or chain them with dependsOn.",
  },
  "no-deps": {
    min: 2,
    title: () => "The after-rebase gate couldn't run: the worktree had no dependencies",
    fix: () => "Accepting a branch re-gates it in a fresh worktree without node_modules. Make sure setupWorktree runs the dependency install (or links node_modules) before the gate, for accepts as well as new work.",
  },
  "harness-start": {
    min: 1,
    title: (g) => `A worker harness failed to start: ${g.detail}`,
    fix: (g) =>
      /unknown agent/.test(g.detail)
        ? "The harness couldn't find the agent's definition where it ran. A worktree only has what is committed on main: commit .agents/agents."
        : "The agent CLI died before its first turn: wrong arguments, a missing binary, or expired auth. Check that harness's provider settings in foundary.config.js / foundary.settings.json and run it once by hand.",
  },
  "out-of-attempts": {
    min: 2,
    title: () => "Tickets keep running out of attempts",
    fix: () => "Several tickets failed every attempt. Look at what they share (area, kind, harness): split them smaller, add the missing domain facts to their notes or .agents/context, or raise queue.maxAttempts if they were close.",
  },
  "gate-check": {
    min: 3,
    title: (g) => `Workers keep failing the ${g.sub} check`,
    fix: (g) =>
      `${g.reason ? `Most common cause: “${g.reason}”. ` : ""}${GATE_FIX[g.sub] ?? "Put the rule workers keep breaking into .agents/context/common.md (or run the monitor so it promotes it)."}`,
  },
  "agent-failed": {
    min: 2,
    title: (g) => `${g.provider ? `${g.provider} ` : ""}runs keep failing (${[...(g.agents ?? [])].join(", ")}): ${g.detail}`,
    fix: () => "The same error ends agent runs repeatedly. Check the harness's provider, model and CLI arguments in foundary.config.js / foundary.settings.json, and the run logs for the full error.",
  },
  rejected: {
    min: 2,
    title: () => "You keep rejecting finished work",
    fix: () => "Repeated rejections mean workers miss something you expect. Put what your rejection reasons have in common into .agents/context/common.md, or into acceptance criteria the foreman writes, so the next tickets carry it.",
  },
  blocked: {
    min: 2,
    title: (g) => `Tickets keep blocking on the same thing: ${g.detail}`,
    fix: () => "The same blocker comes back. Answer it once in .agents/context/common.md (or the atlas) so workers don't need to ask, or fix what it points at.",
  },
};

/** A proposal's first sentence, for lists; its page has the whole text. */
function proposalTitle(text) {
  const first = text.split("\n")[0].match(/^.+?(?<!\b(?:e\.g|i\.e|etc))[.?!](?=\s|$)/)?.[0] ?? text.split("\n")[0];
  const line = first.replace(/\.$/, "");
  return line.length > 180 ? `${line.slice(0, 179)}…` : line;
}

/** One of the monitor's proposals, in the shape of a grouped problem. */
function proposalGroup({ t, text }) {
  const tickets = [...new Set(text.match(/\bt-\d+\b/g) ?? [])];
  return {
    id: `proposal:${hash(text)}`, rule: "proposal", title: proposalTitle(text), detail: "", suggestion: text, count: 1,
    tickets, agents: ["monitor"], provider: null, occurrences: [], firstSeen: t, lastSeen: t,
  };
}

/**
 * Group the factory's failures into suggested improvements, and list the monitor's proposals with them.
 * @param {{ tickets: any[]; events: any[]; proposals?: { t: string; text: string }[]; landed?: Map<string, { sha: string; at: string }>; now?: number; store?: { dismissed?: Record<string, string> } }} input
 */
export function buildImprovements({ tickets, events, proposals = [], landed = new Map(), now = Date.now(), store = readStore() }) {
  const since = now - WINDOW_DAYS * 86_400_000;
  const recent = (t) => Date.parse(t) >= since;
  const groups = new Map();
  const add = (rule, sub, occ, extra = {}) => {
    const id = `${rule}:${hash(sub ?? "")}`;
    const g = groups.get(id) ?? { id, rule, sub, count: 0, tickets: new Set(), firstSeen: occ.t, lastSeen: occ.t, detail: occ.detail, ...extra };
    g.count++;
    (g.seen ??= []).push({ t: occ.t, ticket: /^t-[a-z0-9]+$/.test(occ.ticket ?? "") ? occ.ticket : null, detail: occ.detail ?? "" });
    if (/^t-[a-z0-9]+$/.test(occ.ticket ?? "")) g.tickets.add(occ.ticket);
    if (extra.agent) (g.agents ??= new Set()).add(extra.agent);
    if (occ.t < g.firstSeen) g.firstSeen = occ.t;
    if (occ.t >= g.lastSeen) {
      g.lastSeen = occ.t;
      if (occ.detail) g.detail = occ.detail;
      if (extra.reason) g.reason = extra.reason;
    }
    g.detail ||= occ.detail;
    g.reason ||= extra.reason;
    groups.set(id, g);
  };

  for (const t of tickets) {
    const hist = t.history ?? [];
    hist.forEach((h, i) => {
      if (!h.note || !recent(h.t)) return;
      // a pre-explanation "changed nothing": it landed already if the run before it crashed, or main has it from before
      const legacyCause = () => {
        const prev = hist[i - 2]?.note ?? "";
        const l = landed.get(t.id);
        if (/^crashed:/.test(prev) || (l && Date.parse(l.at) < Date.parse(h.t) && !/retry requested|rejected/.test(prev))) return "already-merged";
        return "unexplained";
      };
      const c = classifyNote(h.note, { legacyCause });
      if (c) add(c.rule, c.sub, { t: h.t, ticket: t.id, detail: c.detail });
      else if (h.status === "blocked" && !/^(blocked by human|on hold)/i.test(h.note)) add("blocked", normalize(h.note).slice(0, 80), { t: h.t, ticket: t.id, detail: h.note.split("\n")[0].slice(0, 160) });
      else if (h.status === "failed") add("out-of-attempts", "", { t: h.t, ticket: t.id, detail: h.note });
    });
  }

  for (const e of events) {
    if (!e.t || !recent(e.t)) continue;
    if (e.type === "gate" && e.ok === false)
      for (const check of e.checks ?? []) {
        const reason = (e.reasons?.[check] ?? [])[0];
        add("gate-check", check, { t: e.t, ticket: e.ticket, detail: reason ? String(reason).slice(0, 160) : "" }, { reason: reason ? String(reason).slice(0, 160) : "" });
      }
    else if (e.type === "agent_run" && e.ok === false && e.error)
      add("agent-failed", `${e.provider ?? ""}:${normalize(e.error).slice(0, 60)}`, { t: e.t, ticket: e.ticket, detail: String(e.error).split("\n")[0].slice(0, 160) }, { agent: e.agent, provider: e.provider });
    else if (e.type === "human_reject") add("rejected", "", { t: e.t, ticket: e.ticket, detail: String(e.reason ?? "").slice(0, 160) });
  }

  const dismissed = store.dismissed ?? {};
  const opened = store.opened ?? {};
  const problems = [...groups.values()]
    .filter((g) => g.count >= RULES[g.rule].min && (g.rule !== "gate-check" || g.tickets.size >= 2))
    .map((g) => ({
      id: g.id,
      rule: g.rule,
      title: RULES[g.rule].title(g),
      detail: g.detail,
      suggestion: RULES[g.rule].fix(g),
      count: g.count,
      tickets: [...g.tickets],
      agents: [...(g.agents ?? [])],
      provider: g.provider ?? null,
      // each time it happened, newest first (capped): the detail page's activity list
      occurrences: g.seen.sort((a, b) => b.t.localeCompare(a.t)).slice(0, 30),
      firstSeen: g.firstSeen,
      lastSeen: g.lastSeen,
    }));
  return [...problems, ...proposals.filter((p) => recent(p.t)).map(proposalGroup)]
    .map((g) => {
      const at = dismissed[g.id];
      return {
        ...g,
        // open until dismissed; once dismissed it is never raised again, even if it recurs
        isNew: !at,
        // unread until its page is opened, and unread again if it happens after that (while still open)
        unread: !at && (!opened[g.id] || Date.parse(g.lastSeen) > Date.parse(opened[g.id])),
        dismissedAt: at ?? null,
      };
    })
    .sort((a, b) => Number(b.isNew) - Number(a.isNew) || b.lastSeen.localeCompare(a.lastSeen));
}

export const readStore = () => readJson(storePath(), { dismissed: {}, opened: {} });

/** Mark suggestions as read: their page was opened, so they stop showing as new. */
export function openImprovements(ids, { now = new Date().toISOString() } = {}) {
  const s = readStore();
  s.opened ??= {};
  for (const id of ids) s.opened[id] = now;
  writeJson(storePath(), s);
  return s;
}

/** Dismiss (or, with `restore`, bring back) suggestions by id. */
export function dismissImprovements(ids, { restore = false, now = new Date().toISOString() } = {}) {
  const s = readStore();
  s.dismissed ??= {};
  for (const id of ids) {
    if (restore) delete s.dismissed[id];
    else s.dismissed[id] = now;
  }
  writeJson(storePath(), s);
  return s;
}

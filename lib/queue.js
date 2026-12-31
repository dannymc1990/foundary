// The single work queue: one JSON file per ticket in .foundary/tickets.
// Dispatch is plain code: the dispatch order (lib/order.js: your placing, else highest priority first),
// and never two tickets on the same area at once.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { event } from "./metrics";
import { dispatchOrder } from "./order";
import { ensureDir, readJson, similarity, stateDir, writeJson } from "./util";

/**
 * @typedef {| "open" // waiting for a worker
 *   | "triage" // a feature waiting for the foreman to split it
 *   | "claimed" // a worker is on it
 *   | "review" // done, waiting on a branch for a human to accept
 *   | "verify" // merged, waiting for the next snapshot to confirm it held up
 *   | "done" // survived the snapshot
 *   | "split" // a feature that was broken into child tickets
 *   | "blocked" // a worker could not finish; needs a human
 *   | "failed" // ran out of attempts
 *   | "dropped"} Status
 */

/**
 * @typedef {"feature" | "bug" | "ux" | "health" | "garden" | "docs" | "chore"} Kind
 */

/**
 * @typedef {{
 *   id: string;
 *   title: string;
 *   kind: Kind;
 *   // Which harness builds it: "visual" (UI, artwork, sound, graphics) or "coding". Unset: ux tickets
 *   // are visual, everything else coding (config.js categoryFor).
 *   category?: "coding" | "visual";
 *   status: Status;
 *   // 0..3. Humans default to 3, sensors are capped at 2, so your priorities always win.
 *   priority: number;
 *   // Paths (or globs) the change should stay inside. Also the lock: overlapping areas never run in parallel.
 *   area: string[];
 *   // Outcome statements. Workers turn these into [spec] tests.
 *   acceptance: string[];
 *   // Context that travels with the ticket.
 *   notes?: string;
 *   atlas?: string[];
 *   evidence?: string[];
 *   source: string; // "human", "sensor-bugs", "monitor", "worker:<id>", ...
 *   // Which sensor checks this ticket after it merges.
 *   verifier?: string;
 *   parent?: string;
 *   // Tickets this one builds on. It is not dispatched until each is merged (see depsMet).
 *   dependsOn?: string[];
 *   causedBy?: string;
 *   testBudget?: number;
 *   attempts: number;
 *   branch?: string;
 *   // Commit the next attempt starts from instead of main: a rejected attempt to fix, not redo.
 *   resume?: string;
 *   // `resume` is finished work that only failed to merge: with nothing left to change, it is merged as it is.
 *   handedBack?: boolean;
 *   // `resume` is work to finish: what a stopped worker had, or what `retry --from` named. If nothing is left to
 *   // change it is merged as it is.
 *   unfinished?: boolean;
 *   createdAt: string;
 *   updatedAt: string;
 *   history: { t: string; status: Status; note?: string }[];
 * }} Ticket
 */

const VERIFIER_BY_KIND = {
  bug: "sensor-bugs",
  ux: "sensor-ux",
  feature: "sensor-ux",
  health: "sensor-health",
  garden: "sensor-health",
  chore: "sensor-health",
};

function dir() {
  return ensureDir(join(stateDir(), "tickets"));
}

export function loadAll() {
  const d = dir();
  return readdirSync(d)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson(join(d, f), null))
    .filter((t) => !!t);
}

export function get(id) {
  const p = join(dir(), `${id}.json`);
  if (existsSync(p)) return readJson(p, null);
  // allow unique prefixes of the old random ids; a number names exactly one ticket (t-1 is never t-12)
  if (/^t-\d+$/.test(id)) return null;
  const hits = loadAll().filter((t) => t.id.startsWith(id));
  return hits.length === 1 ? hits[0] : null;
}

export function save(t) {
  t.updatedAt = new Date().toISOString();
  writeJson(join(dir(), `${t.id}.json`), t);
}

export function setStatus(t, status, note) {
  t.status = status;
  t.history.push({ t: new Date().toISOString(), status, ...(note ? { note } : {}) });
  save(t);
}

/**
 * The next ticket id: t-1, t-2, … always counting up, never reused (the last number is kept in
 * state/ticket-seq.json, so it survives tickets being deleted). The ticket's file is claimed with an
 * exclusive create, so two processes adding tickets at once can't get the same number.
 */
function nextId() {
  const seqPath = join(stateDir(), "ticket-seq.json");
  const used = readdirSync(dir()).map((f) => Number(f.match(/^t-(\d+)\.json$/)?.[1] ?? 0));
  let n = Math.max(0, Number(readJson(seqPath, 0)) || 0, ...used);
  for (;;) {
    n++;
    try {
      writeFileSync(join(dir(), `t-${n}.json`), "", { flag: "wx" });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  writeJson(seqPath, n);
  return `t-${n}`;
}

/**
 * @typedef {Partial<Ticket> & { title: string }} Draft
 */

/** Create a ticket without checks (humans, the foreman). */
export function create(d, source) {
  const now = new Date().toISOString();
  const kind = d.kind ?? "feature";
  const t = {
    id: nextId(),
    title: d.title.trim(),
    kind,
    category: d.category === "visual" || d.category === "coding" ? d.category : undefined,
    status: d.status ?? (kind === "feature" && !d.acceptance?.length ? "triage" : "open"),
    priority: clamp(d.priority ?? (source === "human" ? 3 : 1), 0, 3),
    area: d.area ?? [],
    acceptance: d.acceptance ?? [],
    notes: d.notes,
    atlas: d.atlas,
    evidence: d.evidence,
    source,
    verifier: d.verifier ?? VERIFIER_BY_KIND[kind],
    parent: d.parent,
    dependsOn: d.dependsOn?.length ? [...new Set(d.dependsOn)] : undefined,
    causedBy: d.causedBy,
    testBudget: d.testBudget,
    attempts: 0,
    createdAt: now,
    updatedAt: now,
    history: [],
  };
  setStatus(t, t.status, `created by ${source}`);
  event({ type: "ticket_created", ticket: t.id, source, kind });
  return t;
}

const ACTIVE = ["open", "triage", "claimed", "review", "verify", "blocked"];

/**
 * Create tickets proposed by agents, with the flood controls applied:
 * required fields, priority cap, duplicate check, per-source cap, queue cap.
 */
export function propose(drafts, source, cfg) {
  const created = [];
  const rejected = [];
  const existing = loadAll().filter((t) => ACTIVE.includes(t.status) || recentlyDone(t));
  let open = existing.filter((t) => t.status === "open").length;
  const cap = source.startsWith("sensor") ? cfg.queue.maxNewPerSensorPerRound : 10;

  for (const d of drafts) {
    const reason = (why) => {
      rejected.push(`${d.title ?? "(untitled)"} — ${why}`);
      event({ type: "ticket_rejected", source, reason: why, title: d.title });
    };
    if (!d.title || typeof d.title !== "string") {
      reason("no title");
      continue;
    }
    if (!Array.isArray(d.acceptance) || d.acceptance.length === 0) {
      reason("no acceptance criteria");
      continue;
    }
    const priority = clamp(Number(d.priority ?? 1), 0, source === "human" ? 3 : 2);
    if (created.length >= cap) {
      reason(`over the ${cap}-ticket cap for one round`);
      continue;
    }
    if (open >= cfg.queue.maxOpen && priority < 2) {
      reason("queue is full and this is not priority 2");
      continue;
    }
    const dupe = [...existing, ...created].find(
      (t) =>
        similarity(`${t.title} ${t.acceptance.join(" ")}`, `${d.title} ${(d.acceptance ?? []).join(" ")}`) >=
          cfg.queue.dedupeThreshold && areasOverlap(t.area, d.area ?? []),
    );
    if (dupe) {
      reason(`duplicate of ${dupe.id} (${dupe.title})`);
      continue;
    }
    const t = create({ ...d, priority, status: undefined }, source);
    created.push(t);
    open++;
  }
  return { created, rejected };
}

function recentlyDone(t) {
  return t.status === "done" && Date.now() - Date.parse(t.updatedAt) < 3 * 86_400_000;
}

/** Two areas overlap when one path is a prefix of the other. Empty area overlaps everything. */
export function areasOverlap(a, b) {
  if (!a.length || !b.length) return true;
  const norm = (p) => p.replace(/\*\*.*$|\*.*$/, "").replace(/\/+$/, "");
  return a.some((x) =>
    b.some((y) => {
      const X = norm(x);
      const Y = norm(y);
      return X === Y || X.startsWith(`${Y}/`) || Y.startsWith(`${X}/`) || X === "" || Y === "";
    }),
  );
}

const MERGED = ["verify", "done"];

/**
 * The dependencies of `t` that are not merged yet, as tickets. A dependency that was dropped or no
 * longer exists never holds anything up (it is not coming). A feature that was split counts as merged
 * once every ticket split from it is.
 */
export function pendingDeps(t, all) {
  const byId = new Map(all.map((x) => [x.id, x]));
  const merged = (d, seen = new Set()) => {
    if (!d || d.status === "dropped" || MERGED.includes(d.status)) return true;
    if (d.status !== "split" || seen.has(d.id)) return false;
    seen.add(d.id);
    const kids = all.filter((x) => x.parent === d.id);
    return kids.length > 0 && kids.every((k) => merged(k, seen));
  };
  return (t.dependsOn ?? []).map((id) => byId.get(id)).filter((d) => d && !merged(d));
}

export const depsMet = (t, all) => pendingDeps(t, all).length === 0;

/** Pick the next ticket a worker may take, or null. Deterministic, no model involved. */
export function nextTicket(cfg) {
  const all = loadAll();
  const busy = all.filter((t) => t.status === "claimed");
  // the dispatch order (lib/order.js): tickets placed by hand keep their place, the rest slot in by priority
  const ordered = dispatchOrder(all.filter((t) => t.status === "open")).map((o) => o.t);
  return (
    ordered.find(
      (t) => t.attempts < cfg.queue.maxAttempts && depsMet(t, all) && !busy.some((b) => areasOverlap(b.area, t.area)),
    ) ?? null
  );
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, Number.isFinite(n) ? Math.round(n) : lo));
}

// ---------------------------------------------------------------- waiting on the human

/** Statuses that need a human before the ticket can move: accept or reject, answer, retry or drop. */
export const NEEDS_HUMAN = ["review", "blocked", "failed"];

/**
 * How many tickets need the human, and whether that is enough for the loop to hold new work
 * (`queue.maxInterjections`; 0 never holds). The loop and the dashboard both ask this.
 */
export function interjections(cfg, all = loadAll()) {
  const by = Object.fromEntries(NEEDS_HUMAN.map((s) => [s, all.filter((t) => t.status === s).length]));
  const n = by.review + by.blocked + by.failed;
  const max = Number(cfg.queue.maxInterjections) || 0;
  return { n, max, by, holding: max > 0 && n >= max };
}

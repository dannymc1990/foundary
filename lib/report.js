// The monitor's numbers, computed deterministically from events.jsonl and the queue.
// Friction signals (questions, repeats, failures, back-and-forth) explain *why* tokens are spent;
// survival tells you whether reducing friction actually helped.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { categoryFor } from "./config";
import { readEvents } from "./metrics";
import { loadAll } from "./queue";
import { ensureDir, similarity, stateDir, today, writeJson } from "./util";

/**
 * @typedef {{
 *   question: string;
 *   count: number;
 *   tickets: number;
 *   askers: string[];
 *   promoted: boolean;
 *   samples: string[];
 * }} Cluster
 */

/**
 * @typedef {{
 *   windowDays: number;
 *   cost: { total: number; byAgent: Record<string, number>; perSurvived: number | null };
 *   daily: UsageDay[];
 *   outcomes: {
 *     merged: number;
 *     survived: number;
 *     regressed: number;
 *     survivalRate: number | null;
 *     rejectedByHuman: number;
 *     blocked: number;
 *     failed: number;
 *   };
 *   asks: {
 *     total: number;
 *     cacheHits: number;
 *     hitRate: number | null;
 *     perTicket: number | null;
 *     unknown: number;
 *     partial: number;
 *     failedQuestions: string[];
 *   };
 *   repeats: Cluster[];
 *   gate: {
 *     runs: number;
 *     failRate: number | null;
 *     byCheck: Record<string, number>;
 *     byReason: { check: string; reason: string; runs: number; tickets: number; newRuns: number }[];
 *     newFailures: number;
 *     retriesPerTicket: number | null;
 *   };
 *   tests: { avgNewPerTicket: number | null; ticketsEditingExistingTests: number; ticketsWithGate: number };
 *   sensors: Record<
 *     string,
 *     { created: number; rejected: number; survived: number; regressed: number; asksPerTicket: number | null }
 *   >;
 *   promotions: { t: string; question: string; file: string; asksBefore: number; asksAfter: number }[];
 * }} Report
 */

/** Which bucket of the cost breakdown an agent run belongs to, by its role (agent name as fallback). */
const GROUPS = [
  ["workers", "Workers", (r) => r.role === "worker" || r.agent === "worker" || r.agent === "gardener"],
  ["sensors", "Sensors", (r) => r.role === "sensor" || String(r.agent).startsWith("sensor")],
  ["scribe", "Scribe", (r) => r.role === "scribe" || r.agent === "scribe"],
  ["foreman", "Foreman", (r) => r.agent === "foreman"],
  ["monitor", "Monitor", (r) => r.agent === "monitor"],
];

/** The [key, label] of a run's bucket; an agent no rule knows lands in Other. */
const groupOf = (r) => GROUPS.find(([, , test]) => test(r)) ?? ["other", "Other"];

/** Most days the usage-by-day chart goes back, whatever the report window is. */
export const USAGE_DAYS = 30;

/**
 * @typedef {{ runs: number; failed: number; turns: number; durationMs: number; inputTokens: number;
 *   outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; cost: number;
 *   estimated: number; unpriced: number }} CostLine
 * `estimated`: the part of `cost` priced from tokens (the harness reported none). `unpriced`: runs with
 * tokens but no price for their model, counted as $0.
 */

const emptyLine = () => ({
  runs: 0,
  failed: 0,
  turns: 0,
  durationMs: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cost: 0,
  estimated: 0,
  unpriced: 0,
});

/** The harness a run used and the category of work it was. Runs logged before categories were Claude. */
export function harnessOf(r) {
  const provider = String(r.provider ?? "claude");
  const category = String(r.category ?? categoryFor(String(r.agent ?? "")));
  return { key: `${provider}/${category}`, provider, category };
}

function addRun(line, r) {
  line.runs++;
  if (!r.ok) line.failed++;
  for (const k of ["turns", "durationMs", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"])
    line[k] += Number(r[k]) || 0;
  line.cost += Number(r.costUsd) || 0;
  if (r.costSource === "estimated") line.estimated += Number(r.costUsd) || 0;
  if (r.costSource === "unpriced") line.unpriced++;
}

/**
 * Agent-run cost split into workers, sensors, scribe, foreman and monitor, each with its agents,
 * plus the tickets that cost the most. Pure: takes the agent_run events and the ticket map.
 */
export function costBreakdown(runs, tickets = new Map()) {
  const groups = new Map();
  const perTicket = new Map();
  const harnesses = new Map();
  for (const r of runs) {
    const h = harnessOf(r);
    if (!harnesses.has(h.key)) harnesses.set(h.key, { ...h, ...emptyLine(), models: new Map() });
    const hl = harnesses.get(h.key);
    addRun(hl, r);
    const m = String(r.model ?? "default");
    if (!hl.models.has(m)) hl.models.set(m, { model: m, ...emptyLine() });
    addRun(hl.models.get(m), r);
    const [key, label] = groupOf(r);
    if (!groups.has(key)) groups.set(key, { key, label, ...emptyLine(), agents: new Map() });
    const g = groups.get(key);
    const agent = String(r.agent);
    if (!g.agents.has(agent)) g.agents.set(agent, { agent, ...emptyLine() });
    addRun(g, r);
    addRun(g.agents.get(agent), r);
    // some runs carry a label rather than a ticket id (the monitor's is "monitor"): count only real tickets
    if (r.ticket && (!tickets.size || tickets.has(r.ticket))) {
      if (!perTicket.has(r.ticket)) perTicket.set(r.ticket, { id: r.ticket, ...emptyLine() });
      addRun(perTicket.get(r.ticket), r);
    }
  }
  const round = (l) => ({ ...l, cost: Number(l.cost.toFixed(4)), estimated: Number(l.estimated.toFixed(4)) });
  return {
    harnesses: [...harnesses.values()]
      .sort((a, b) => b.cost - a.cost)
      .map((h) => ({ ...round(h), models: [...h.models.values()].sort((a, b) => b.cost - a.cost).map(round) })),
    groups: [...groups.values()]
      .sort((a, b) => b.cost - a.cost)
      .map((g) => ({ ...round(g), agents: [...g.agents.values()].sort((a, b) => b.cost - a.cost).map(round) })),
    topTickets: [...perTicket.values()]
      .sort((a, b) => b.cost - a.cost)
      .slice(0, 8)
      .map((t) => ({
        ...round(t),
        title: tickets.get(t.id)?.title ?? null,
        status: tickets.get(t.id)?.status ?? null,
      })),
  };
}

/**
 * @typedef {{ cost: number; tokens: number; runs: number }} Usage `tokens`: input + output, without cache
 * @typedef {Usage & { day: string; cacheReadTokens: number; groups: Record<string, Usage> }} UsageDay
 */

/**
 * Agent usage per UTC day (the day the daily budget counts), oldest first, split by the same groups as
 * the cost breakdown. Runs from the first day with a run up to `end`, at most `days` of them; a day
 * without runs in between is there with zeros. Pure.
 * @returns {UsageDay[]}
 */
export function dailyUsage(runs, { end = today(), days = USAGE_DAYS } = {}) {
  const DAY = 86_400_000;
  const from = new Date(Date.parse(end) - (days - 1) * DAY).toISOString().slice(0, 10);
  const inRange = runs.filter((r) => String(r.t).slice(0, 10) >= from && String(r.t).slice(0, 10) <= end);
  if (!inRange.length) return [];
  const empty = () => ({ cost: 0, tokens: 0, runs: 0 });
  const byDay = new Map();
  const first = inRange.map((r) => r.t.slice(0, 10)).sort()[0];
  for (let t = Date.parse(first); t <= Date.parse(end); t += DAY) {
    const day = new Date(t).toISOString().slice(0, 10);
    byDay.set(day, { day, ...empty(), cacheReadTokens: 0, groups: {} });
  }
  for (const r of inRange) {
    const d = byDay.get(r.t.slice(0, 10));
    const g = (d.groups[groupOf(r)[0]] ??= empty());
    for (const u of [d, g]) {
      u.cost += Number(r.costUsd) || 0;
      u.tokens += (Number(r.inputTokens) || 0) + (Number(r.outputTokens) || 0);
      u.runs++;
    }
    d.cacheReadTokens += Number(r.cacheReadTokens) || 0;
  }
  for (const d of byDay.values())
    for (const u of [d, ...Object.values(d.groups)]) u.cost = Number(u.cost.toFixed(4));
  return [...byDay.values()];
}

function sum(xs) {
  return xs.reduce((a, b) => a + b, 0);
}
function ratio(a, b) {
  return b ? Number((a / b).toFixed(2)) : null;
}

export function promotionsPath() {
  return join(stateDir(), "promotions.jsonl");
}

function readPromotions() {
  const p = promotionsPath();
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** @param {{ since?: string }} [opts] `since`: when the monitor last ran; failures after it count as new */
export function buildReport(cfg, opts = {}) {
  const days = cfg.monitor.windowDays;
  const history = readEvents(Math.max(days, USAGE_DAYS));
  const cutoff = Date.now() - days * 86_400_000;
  const ev = history.filter((e) => Date.parse(e.t) >= cutoff);
  const of = (type) => ev.filter((e) => e.type === type);
  const tickets = new Map(loadAll().map((t) => [t.id, t]));

  // cost
  const runs = of("agent_run");
  const byAgent = {};
  for (const r of runs) byAgent[String(r.agent)] = (byAgent[String(r.agent)] ?? 0) + (Number(r.costUsd) || 0);
  const total = sum(Object.values(byAgent));
  const breakdown = costBreakdown(runs, tickets);

  // outcomes
  const verifies = of("verify");
  const survived = verifies.filter((v) => v.survived).length;
  const regressed = verifies.filter((v) => !v.survived).length;

  // asks
  const asks = of("ask").filter((a) => !a.human);
  const hits = asks.filter((a) => a.hit).length;
  const askTickets = new Set(asks.map((a) => a.ticket).filter(Boolean));
  const unknown = asks.filter((a) => a.confidence === "unknown");
  const partial = asks.filter((a) => a.confidence === "partial");

  // repeated questions: greedy clustering across tickets
  const promos = readPromotions();
  const clusters = [];
  for (const a of asks) {
    const q = String(a.question);
    const c = clusters.find((c) => similarity(c.rep, q) >= 0.5);
    c ? c.items.push(a) : clusters.push({ rep: q, items: [a] });
  }
  const repeats = clusters
    .map((c) => ({
      question: c.rep,
      count: c.items.length,
      tickets: new Set(c.items.map((i) => i.ticket ?? i.asker)).size,
      askers: [...new Set(c.items.map((i) => String(i.asker)))],
      promoted: promos.some((p) => similarity(p.question, c.rep) >= 0.5),
      samples: [...new Set(c.items.map((i) => String(i.question)))].slice(0, 3),
    }))
    .filter((c) => c.tickets >= cfg.monitor.repeatClusterMin)
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);

  // gate
  const gates = of("gate").filter((g) => g.ticket);
  const byCheck = {};
  for (const g of gates) for (const c of g.checks ?? []) byCheck[c] = (byCheck[c] ?? 0) + 1;
  const gateTickets = new Set(gates.map((g) => g.ticket));
  // the same cause (lint rule, failing test, protected path) across runs and tickets
  const isNew = (g) => !opts.since || String(g.t) > opts.since;
  const reasonMap = new Map();
  for (const g of gates)
    for (const [check, list] of Object.entries(g.reasons ?? {}))
      for (const reason of list) {
        const k = `${check}\n${reason}`;
        const e = reasonMap.get(k) ?? { check, reason, runs: 0, ids: new Set(), newRuns: 0 };
        e.runs++;
        e.ids.add(String(g.ticket));
        if (isNew(g)) e.newRuns++;
        reasonMap.set(k, e);
      }
  const byReason = [...reasonMap.values()]
    .map(({ ids, ...e }) => ({ ...e, tickets: ids.size }))
    .sort((a, b) => b.tickets - a.tickets || b.runs - a.runs)
    .slice(0, 25);
  const lastGate = new Map();
  for (const g of gates) if (g.ok) lastGate.set(String(g.ticket), g);

  // per sensor
  const sensors = {};
  const sensorOf = (id) => tickets.get(String(id))?.source ?? "unknown";
  for (const name of [...cfg.sensors, "human", "roadmap", "monitor", "foreman"])
    sensors[name] = { created: 0, rejected: 0, survived: 0, regressed: 0, asksPerTicket: null };
  const bump = (src, k) => {
    sensors[src] ??= { created: 0, rejected: 0, survived: 0, regressed: 0, asksPerTicket: null };
    sensors[src][k]++;
  };
  for (const e of of("ticket_created")) bump(String(e.source), "created");
  for (const e of of("ticket_rejected")) bump(String(e.source), "rejected");
  for (const v of verifies) bump(sensorOf(v.ticket), v.survived ? "survived" : "regressed");
  for (const src of Object.keys(sensors)) {
    const ids = [...tickets.values()].filter((t) => t.source === src).map((t) => t.id);
    const worked = ids.filter((id) => gateTickets.has(id));
    sensors[src].asksPerTicket = ratio(
      asks.filter((a) => ids.includes(String(a.ticket))).length,
      worked.length,
    );
  }

  const promotions = promos
    .filter((p) => Date.now() - Date.parse(p.t) < days * 86_400_000 * 2)
    .map((p) => ({
      ...p,
      asksBefore: asks.filter((a) => a.t < p.t && similarity(String(a.question), p.question) >= 0.5).length,
      asksAfter: asks.filter((a) => a.t >= p.t && similarity(String(a.question), p.question) >= 0.5).length,
    }));

  return {
    windowDays: days,
    daily: dailyUsage(history.filter((e) => e.type === "agent_run")),
    cost: {
      total: Number(total.toFixed(2)),
      byAgent,
      groups: breakdown.groups,
      harnesses: breakdown.harnesses,
      topTickets: breakdown.topTickets,
      perSurvived: survived ? Number((total / survived).toFixed(2)) : null,
    },
    outcomes: {
      merged: of("merge").length,
      survived,
      regressed,
      survivalRate: ratio(survived, survived + regressed),
      rejectedByHuman: of("human_reject").length,
      blocked: [...tickets.values()].filter((t) => t.status === "blocked").length,
      failed: [...tickets.values()].filter((t) => t.status === "failed").length,
    },
    asks: {
      total: asks.length,
      cacheHits: hits,
      hitRate: ratio(hits, asks.length),
      perTicket: ratio(asks.filter((a) => a.ticket).length, askTickets.size || gateTickets.size),
      unknown: unknown.length,
      partial: partial.length,
      failedQuestions: [...unknown, ...partial].map((a) => String(a.question)).slice(0, 15),
    },
    repeats,
    gate: {
      runs: gates.length,
      failRate: ratio(gates.filter((g) => !g.ok).length, gates.length),
      byCheck,
      byReason,
      newFailures: gates.filter((g) => !g.ok && isNew(g)).length,
      retriesPerTicket: ratio(gates.filter((g) => !g.ok).length, gateTickets.size),
    },
    tests: {
      avgNewPerTicket: ratio(
        sum([...lastGate.values()].map((g) => Number(g.testsAdded) || 0)),
        lastGate.size,
      ),
      ticketsEditingExistingTests: [...lastGate.values()].filter((g) => Number(g.testFilesModified) > 0)
        .length,
      ticketsWithGate: lastGate.size,
    },
    sensors,
    promotions,
  };
}

export function reportMarkdown(r) {
  const pct = (x) => (x === null ? "–" : `${Math.round(x * 100)}%`);
  const L = [];
  L.push(`# Factory report — last ${r.windowDays} days (${today()})`, "");
  L.push("## Outcomes", "");
  L.push(
    `- Merged: ${r.outcomes.merged} · survived next snapshot: ${r.outcomes.survived} · regressed: ${r.outcomes.regressed} · survival rate: ${pct(r.outcomes.survivalRate)}`,
  );
  L.push(
    `- Rejected by human: ${r.outcomes.rejectedByHuman} · blocked: ${r.outcomes.blocked} · failed: ${r.outcomes.failed}`,
  );
  L.push(`- Cost: $${r.cost.total} total · **$${r.cost.perSurvived ?? "–"} per survived change**`);
  L.push(
    `- By agent: ${
      Object.entries(r.cost.byAgent)
        .map(([k, v]) => `${k} $${v.toFixed(2)}`)
        .join(" · ") || "–"
    }`,
  );
  for (const h of r.cost.harnesses ?? [])
    L.push(
      `  - Harness ${h.provider} (${h.category}): $${h.cost.toFixed(2)}${h.estimated ? ` ($${h.estimated.toFixed(2)} estimated from tokens)` : ""} · ${h.runs} runs · ${h.inputTokens + h.outputTokens} tokens + ${h.cacheReadTokens} cache read${h.unpriced ? ` · ${h.unpriced} runs unpriced` : ""}`,
    );
  for (const g of r.cost.groups ?? [])
    L.push(
      `  - ${g.label}: $${g.cost.toFixed(2)} · ${g.runs} runs (${g.failed} failed) · $${(g.runs ? g.cost / g.runs : 0).toFixed(2)}/run · ${g.inputTokens + g.outputTokens} tokens + ${g.cacheReadTokens} cache read`,
    );
  const top = (r.cost.topTickets ?? []).filter((t) => t.cost > 0).slice(0, 5);
  if (top.length) L.push(`- Dearest tickets: ${top.map((t) => `${t.id} $${t.cost.toFixed(2)} (${t.runs} runs)`).join(" · ")}`);
  L.push("");
  L.push("## Questions to the scribe", "");
  L.push(
    `- ${r.asks.total} questions · cache hit rate ${pct(r.asks.hitRate)} · ${r.asks.perTicket ?? "–"} per ticket`,
  );
  L.push(`- Could not answer: ${r.asks.unknown} · partial: ${r.asks.partial}`);
  if (r.asks.failedQuestions.length)
    L.push("", "Unanswered or partial (likely doc gaps):", ...r.asks.failedQuestions.map((q) => `- ${q}`));
  L.push("", "## Repeated questions (context that should travel with the ticket)", "");
  if (!r.repeats.length) L.push("_None above the threshold._");
  for (const c of r.repeats)
    L.push(
      `- **${c.question}** — ${c.count}× across ${c.tickets} tickets (${c.askers.join(", ")})${c.promoted ? " · already promoted" : ""}`,
    );
  L.push("", "## Promotions — did they work?", "");
  if (!r.promotions.length) L.push("_No promotions yet._");
  for (const p of r.promotions)
    L.push(`- ${p.question} → ${p.file}: ${p.asksBefore} asks before, ${p.asksAfter} after`);
  L.push("", "## Gate", "");
  L.push(
    `- ${r.gate.runs} runs · fail rate ${pct(r.gate.failRate)} · ${r.gate.retriesPerTicket ?? "–"} failed runs per ticket`,
  );
  L.push(
    `- Failures by check: ${
      Object.entries(r.gate.byCheck)
        .map(([k, v]) => `${k} ${v}`)
        .join(" · ") || "none"
    }`,
    `- Failed runs since the monitor last ran: ${r.gate.newFailures}`,
    "",
  );
  L.push("### Recurring gate failures (same cause)", "");
  if (!r.gate.byReason.length) L.push("_No causes recorded yet._");
  for (const g of r.gate.byReason)
    L.push(
      `- \`${g.check}\` **${g.reason}** — ${g.runs} failed runs across ${g.tickets} ticket${g.tickets === 1 ? "" : "s"}${g.newRuns ? ` · ${g.newRuns} new` : ""}`,
    );
  L.push("", "## Tests", "");
  L.push(`- Avg new test cases per ticket: ${r.tests.avgNewPerTicket ?? "–"}`);
  L.push(
    `- Tickets that edited existing tests: ${r.tests.ticketsEditingExistingTests} of ${r.tests.ticketsWithGate} (brittleness signal)`,
    "",
  );
  L.push(
    "## Ticket sources",
    "",
    "| source | created | rejected | survived | regressed | asks/ticket |",
    "|---|---|---|---|---|---|",
  );
  for (const [k, s] of Object.entries(r.sensors))
    if (s.created || s.rejected || s.survived || s.regressed)
      L.push(
        `| ${k} | ${s.created} | ${s.rejected} | ${s.survived} | ${s.regressed} | ${s.asksPerTicket ?? "–"} |`,
      );
  return `${L.join("\n")}\n`;
}

export function saveReport(r) {
  const dir = ensureDir(join(stateDir(), "reports"));
  const md = join(dir, `${today()}.md`);
  writeFileSync(md, reportMarkdown(r));
  writeJson(join(dir, `${today()}.json`), r);
  return md;
}

// ---------------------------------------------------------------- proposals already raised

export const proposalsPath = () => join(stateDir(), "proposals.jsonl");

/**
 * Every proposal the monitor has ever put to the human, oldest first (a daily report file is rewritten, so this is the record).
 * @returns {{ t: string; text: string }[]}
 */
export function readProposals() {
  if (!existsSync(proposalsPath())) return [];
  return readFileSync(proposalsPath(), "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        const { t, text } = JSON.parse(l);
        return text ? [{ t: String(t), text: String(text) }] : [];
      } catch {
        return [];
      }
    });
}

export const pastProposals = () => readProposals().map((p) => p.text);

/** Drop proposals the human has already been given (same words, or close enough), and repeats within the list. */
export function freshProposals(list, past = pastProposals()) {
  const seen = [...past];
  const out = [];
  for (const p of list ?? []) {
    const text = String(p ?? "").trim();
    if (!text || seen.some((q) => similarity(q, text) >= 0.6)) continue;
    seen.push(text);
    out.push(text);
  }
  return out;
}

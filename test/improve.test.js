// No-change explanations (lib/nochange.js) and the Improvements page's grouping (lib/improve.js).
// Run with: bun test ./test/improve.test.js
import { expect, test } from "bun:test";

import { buildImprovements, normalize } from "../lib/improve";
import { explainNoChange, needsReportNudge } from "../lib/nochange";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const at = (h) => new Date(NOW - h * 3_600_000).toISOString();

// ---------------------------------------------------------------- explainNoChange

test("a ticket whose commit already landed goes to verify instead of blocking", () => {
  const t = { id: "t-7", history: [{ t: at(2), status: "open", note: "crashed: EPERM" }, { t: at(1), status: "claimed", note: "picked up" }] };
  const why = explainNoChange(t, { landed: { sha: "bcdc742", at: at(1.5), subject: "factory(t-7): x" }, out: { summary: "already merged" } });
  expect(why.code).toBe("already-merged");
  expect(why.status).toBe("verify");
  expect(why.note).toContain("bcdc742");
});

test("a ticket reopened by a human after it landed is not treated as already merged", () => {
  const t = { id: "t-9", history: [{ t: at(1), status: "open", note: "retry requested by human" }] };
  const why = explainNoChange(t, { landed: { sha: "abc1234", at: at(5), subject: "" }, out: { summary: "The test already passes, so I changed nothing." } });
  expect(why.code).toBe("already-satisfied");
  expect(why.status).toBe("blocked");
  expect(why.note).toContain("The test already passes");
  expect(why.note).toContain("abc1234");
});

test("the worker's own report names a refused tool", () => {
  const why = explainNoChange({ id: "t-1" }, { out: { summary: "Exporting the old tree needs approval I don't have, so I made no code changes." }, run: { turns: 14 } });
  expect(why.code).toBe("tool-refused");
  expect(why.note).toContain("after 14 turns");
});

test("no report and no change quotes the worker's last words; a failed run gives its error", () => {
  const silent = explainNoChange({ id: "t-1" }, { run: { ok: true, turns: 3, text: "Looking at the menu.\nRunning the tests now." } });
  expect(silent.code).toBe("no-report");
  expect(silent.note).toContain("Running the tests now.");
  const failed = explainNoChange({ id: "t-1" }, { run: { ok: false, turns: 2, error: "timed out" } });
  expect(failed.code).toBe("run-failed");
  expect(failed.note).toContain("timed out");
});

test("no explanation ever falls back to the bare old message", () => {
  for (const facts of [{}, { out: { summary: "Done." } }, { run: { ok: true } }])
    expect(explainNoChange({ id: "t-1" }, facts).note).not.toBe("worker finished but changed nothing");
});

// ---------------------------------------------------------------- buildImprovements

const ticket = (id, history) => ({ id, history });

test("one no-change run is enough to suggest an improvement; it is new until dismissed", () => {
  const tickets = [ticket("t-1", [{ t: at(3), status: "blocked", note: "no changes: the worker found nothing left to do. It reported: “already passes”" }])];
  const [row] = buildImprovements({ tickets, events: [], now: NOW, store: { dismissed: {} } });
  expect(row.rule).toBe("no-change");
  expect(row.isNew).toBe(true);
  expect(row.suggestion.length).toBeGreaterThan(40);

  const dismissed = buildImprovements({ tickets, events: [], now: NOW, store: { dismissed: { [row.id]: at(1) } } });
  expect(dismissed[0].isNew).toBe(false);
});

test("a dismissed suggestion is not raised again when the problem happens after the dismissal", () => {
  const note = "no changes: the worker found nothing left to do. It reported: “x”";
  const before = [ticket("t-1", [{ t: at(5), status: "blocked", note }])];
  const [row] = buildImprovements({ tickets: before, events: [], now: NOW, store: { dismissed: {} } });
  const after = [...before, ticket("t-2", [{ t: at(1), status: "blocked", note }])];
  const [again] = buildImprovements({ tickets: after, events: [], now: NOW, store: { dismissed: { [row.id]: at(3) } } });
  expect(again.id).toBe(row.id);
  expect(again.isNew).toBe(false);
  expect(again.unread).toBe(false);
  expect(again.count).toBe(2);
});

test("an old 'changed nothing' right after a crash is recognised as an already-merged ticket", () => {
  const tickets = [
    ticket("t-7", [
      { t: at(3), status: "open", note: "crashed: EPERM: operation not permitted, rename 'D:\\x\\loop.json.tmp' -> 'D:\\x\\loop.json'" },
      { t: at(2.9), status: "claimed", note: "picked up" },
      { t: at(2.8), status: "blocked", note: "worker finished but changed nothing" },
    ]),
  ];
  const rows = buildImprovements({ tickets, events: [], now: NOW, store: { dismissed: {} } });
  expect(rows.map((r) => r.rule).sort()).toEqual(["crash", "no-change"]);
  expect(rows.find((r) => r.rule === "no-change").title).toMatch(/picked up again/);
  expect(rows.find((r) => r.rule === "crash").suggestion).toMatch(/locked/);
});

test("repeats of the same cause group into one row, and one-off ordinary failures stay out", () => {
  const conflict = (id, h) => ticket(id, [{ t: at(h), status: "open", note: "merge conflict with main, not auto-resolved: Rebasing (1/1)" }]);
  const rows = buildImprovements({
    tickets: [conflict("t-1", 4), conflict("t-2", 3), ticket("t-3", [{ t: at(2), status: "open", note: "gate failed after rebase: lint" }])],
    events: [],
    now: NOW,
    store: { dismissed: {} },
  });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ rule: "merge-conflict", count: 2, tickets: ["t-1", "t-2"] });
});

test("failed agent runs group by provider and error across agents; old events fall outside the window", () => {
  const fail = (agent, h) => ({ t: at(h), type: "agent_run", agent, provider: "agy", ok: false, error: 'Error: -p took "--output-format" as its prompt' });
  const rows = buildImprovements({ tickets: [], events: [fail("worker", 1), fail("sensor-ux", 2), fail("worker", 24 * 40)], now: NOW, store: { dismissed: {} } });
  expect(rows).toHaveLength(1);
  expect(rows[0].count).toBe(2);
  expect(rows[0].title).toContain("worker");
  expect(rows[0].title).toContain("sensor-ux");
});

test("normalize drops paths, ids, hashes and numbers so the same error groups", () => {
  expect(normalize("EPERM: rename 'D:\\a\\loop.json.123.tmp' -> 'D:\\a\\loop.json'")).toBe(normalize("EPERM: rename 'C:\\b\\loop.json.9.tmp' -> 'C:\\b\\loop.json'"));
  expect(normalize("t-12 failed at abc1234f after 3 tries")).toBe("<ticket> failed at <sha> after N tries");
});

test("a suggestion is unread until its page is opened, and unread again if it happens after that", () => {
  const note = "no changes: the worker found nothing left to do. It reported: “x”";
  const before = [ticket("t-1", [{ t: at(5), status: "blocked", note }])];
  const [row] = buildImprovements({ tickets: before, events: [], now: NOW, store: { dismissed: {} } });
  expect(row.unread).toBe(true);
  const [read] = buildImprovements({ tickets: before, events: [], now: NOW, store: { dismissed: {}, opened: { [row.id]: at(4) } } });
  expect(read.unread).toBe(false);
  expect(read.isNew).toBe(true); // opening reads it; only dismissing moves it to the dismissed list
  const after = [...before, ticket("t-2", [{ t: at(1), status: "blocked", note }])];
  const [again] = buildImprovements({ tickets: after, events: [], now: NOW, store: { dismissed: {}, opened: { [row.id]: at(4) } } });
  expect(again.unread).toBe(true);
  const [gone] = buildImprovements({ tickets: before, events: [], now: NOW, store: { dismissed: { [row.id]: at(4) } } });
  expect(gone.unread).toBe(false);
});

// ---------------------------------------------------------------- needsReportNudge

test("an agy worker that stopped without its final JSON is asked once more on the same conversation", () => {
  const run = { ok: true, provider: "agy", sessionId: "c-1" };
  expect(needsReportNudge(run, null)).toBe(true);
  // it reported, the run failed, there's no conversation to resume, or it isn't agy: leave it alone
  expect(needsReportNudge(run, { status: "done" })).toBe(false);
  expect(needsReportNudge({ ...run, ok: false }, null)).toBe(false);
  expect(needsReportNudge({ ...run, sessionId: undefined }, null)).toBe(false);
  expect(needsReportNudge({ ...run, provider: "claude" }, null)).toBe(false);
});

test("a monitor proposal is listed with its ticket, and stays dismissed", () => {
  const text = "Drop t-385 with `bun node_modules/foundary/cli.js drop t-385`, not re-file it. t-326 covers it.";
  const proposals = [{ t: at(2), text }, { t: at(31 * 24), text: "Too old to show." }];
  const rows = buildImprovements({ tickets: [], events: [], proposals, now: NOW, store: { dismissed: {} } });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ rule: "proposal", suggestion: text, tickets: ["t-385", "t-326"], isNew: true, unread: true });
  expect(rows[0].title).toBe("Drop t-385 with `bun node_modules/foundary/cli.js drop t-385`, not re-file it");
  const [after] = buildImprovements({ tickets: [], events: [], proposals, now: NOW, store: { dismissed: { [rows[0].id]: at(1) } } });
  expect(after).toMatchObject({ isNew: false, unread: false });
});

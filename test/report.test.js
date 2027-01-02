// Cost breakdown (lib/report.js costBreakdown): where agent spend goes. Run with: bun test ./test/report.test.js
import { expect, test } from "bun:test";

import { costBreakdown, dailyUsage, freshProposals } from "../lib/report";

const run = (agent, role, costUsd, extra = {}) => ({ type: "agent_run", agent, role, costUsd, ok: true, ...extra });

test("runs are grouped into workers, sensors, scribe, foreman and monitor, dearest group first", () => {
  const { groups } = costBreakdown([
    run("worker", "worker", 2),
    run("gardener", "worker", 1),
    run("sensor-bugs", "sensor", 0.5),
    run("sensor-ux", "sensor", 0.25),
    run("scribe", "scribe", 0.1),
    run("foreman", "readonly", 0.3),
    run("monitor", "monitor", 0.2),
  ]);
  expect(groups.map((g) => g.key)).toEqual(["workers", "sensors", "foreman", "monitor", "scribe"]);
  const workers = groups[0];
  expect(workers.cost).toBe(3);
  expect(workers.agents.map((a) => a.agent)).toEqual(["worker", "gardener"]);
  expect(groups[1].agents.map((a) => a.agent)).toEqual(["sensor-bugs", "sensor-ux"]);
});

test("each line totals runs, failures and tokens", () => {
  const { groups } = costBreakdown([
    run("worker", "worker", 1, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, turns: 4 }),
    run("worker", "worker", 1, { ok: false, inputTokens: 20, outputTokens: 5, turns: 6 }),
  ]);
  expect(groups[0]).toMatchObject({ runs: 2, failed: 1, inputTokens: 30, outputTokens: 10, cacheReadTokens: 100, turns: 10 });
});

test("an unknown agent lands in Other instead of being lost", () => {
  expect(costBreakdown([run("mystery", "mystery", 1)]).groups.map((g) => g.label)).toEqual(["Other"]);
});

test("the dearest tickets carry their title and status, and run labels are not tickets", () => {
  const tickets = new Map([
    ["t-1", { title: "Fix checkout", status: "review" }],
    ["t-2", { title: "Tidy menu", status: "done" }],
  ]);
  const { topTickets } = costBreakdown(
    [
      run("worker", "worker", 3, { ticket: "t-1" }),
      run("worker", "worker", 1, { ticket: "t-2" }),
      run("monitor", "monitor", 9, { ticket: "monitor" }),
    ],
    tickets,
  );
  expect(topTickets.map((t) => [t.id, t.cost, t.title])).toEqual([
    ["t-1", 3, "Fix checkout"],
    ["t-2", 1, "Tidy menu"],
  ]);
});

test("usage is totalled per day and group, and a day without runs still shows as zero", () => {
  const days = dailyUsage(
    [
      run("worker", "worker", 2, { t: "2027-01-01T23:59:59.000Z", inputTokens: 10, outputTokens: 5, cacheReadTokens: 100 }),
      run("scribe", "scribe", 1, { t: "2027-01-01T08:00:00.000Z" }),
      run("worker", "worker", 4, { t: "2027-01-03T00:00:00.000Z" }),
    ],
    { end: "2027-01-04" },
  );
  expect(days.map((d) => [d.day, d.cost, d.runs])).toEqual([
    ["2027-01-01", 3, 2],
    ["2027-01-02", 0, 0],
    ["2027-01-03", 4, 1],
    ["2027-01-04", 0, 0],
  ]);
  expect(days[0]).toMatchObject({ tokens: 15, cacheReadTokens: 100 });
  expect(days[0].groups).toMatchObject({ workers: { cost: 2, runs: 1 }, scribe: { cost: 1, runs: 1 } });
});

test("usage by day keeps only the most recent days, and is empty without runs", () => {
  const runs = [
    run("worker", "worker", 9, { t: "2026-12-01T10:00:00.000Z" }),
    run("worker", "worker", 1, { t: "2027-01-02T10:00:00.000Z" }),
  ];
  expect(dailyUsage(runs, { end: "2027-01-03", days: 2 }).map((d) => [d.day, d.cost])).toEqual([
    ["2027-01-02", 1],
    ["2027-01-03", 0],
  ]);
  expect(dailyUsage([], { end: "2027-01-03" })).toEqual([]);
});

test("a monitor proposal already put to the human is not raised again, reworded or repeated", () => {
  const past = ["Add a lint rule banning Math.random in src/terrain"];
  const out = freshProposals(
    [
      "Add a lint rule banning Math.random in src/terrain.",
      "add a lint rule banning math.random in src/terrain",
      "Raise the daily budget to 40",
      "Raise the daily budget to 40",
      "",
    ],
    past,
  );
  expect(out).toEqual(["Raise the daily budget to 40"]);
});

// A worker that finds its ticket already done on main (lib/loop.js): the ticket's sensor confirms it and
// the ticket is dropped without asking the human. Uses a throwaway repo and a stand-in agent.
// Run with: bun test ./test/alreadydone.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaults } from "../lib/config";
import { git } from "../lib/git";
import { work } from "../lib/loop";
import { worthConfirming } from "../lib/nochange";
import { create, get, interjections } from "../lib/queue";

const env = { FACTORY_ROOT: process.env.FACTORY_ROOT, FACTORY_STATE: process.env.FACTORY_STATE, FACTORY_HARNESS: process.env.FACTORY_HARNESS };
let base;
let cfg;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "factory-already-"));
  const root = join(base, "repo");
  mkdirSync(root);
  process.env.FACTORY_ROOT = root;
  process.env.FACTORY_STATE = join(base, "state");
  delete process.env.FACTORY_HARNESS;
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  cpSync(join(import.meta.dir, "../.agents/agents"), join(root, ".agents/agents"), { recursive: true });
  writeFileSync(join(root, "base.txt"), "base\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
  // the stand-in agent: replies with <role>.json, and notes that it ran
  const agent = join(base, "agent.js");
  writeFileSync(
    agent,
    `import { readFileSync, writeFileSync } from "node:fs";
const role = process.env.FACTORY_AGENT.startsWith("sensor") ? "sensor" : "worker";
writeFileSync(import.meta.dir + "/" + role + ".ran", "");
console.log("Final report: " + readFileSync(import.meta.dir + "/" + role + ".json", "utf8"));`,
  );
  cfg = structuredClone(defaults);
  cfg.mainBranch = "main";
  cfg.worktreesDir = "../worktrees";
  cfg.worktreeSetup = [];
  cfg.gate.lint = null;
  cfg.gate.typecheck = null;
  const slot = { harness: "fake", args: `"${agent.replaceAll("\\", "/")}"` };
  cfg.harness.harnesses = [{ name: "fake", exe: process.execPath }];
  cfg.harness.assign = { coding: slot, visual: slot, qa: slot };
});

afterEach(() => {
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const DONE = { status: "done", summary: "No change needed: already fixed on main by ab4a6b7 (t-1)." };

/** Work one ticket with these replies from the worker and the sensor; returns the ticket afterwards. */
async function run(worker, sensor, source = "worker:t-99") {
  writeFileSync(join(base, "worker.json"), JSON.stringify(worker));
  writeFileSync(join(base, "sensor.json"), JSON.stringify(sensor));
  const t = create({ title: "fix it", kind: "bug", acceptance: ["it works"] }, source);
  await work(cfg, t);
  return get(t.id);
}
const statuses = (t) => t.history.map((h) => h.status);
const sensorRan = () => existsSync(join(base, "sensor.ran"));

test("[spec] a ticket already done on main is dropped once its sensor confirms it, and never needs the human", async () => {
  const t = await run(DONE, { satisfied: true, note: "ab4a6b7 fixed it" });
  expect(t.status).toBe("dropped");
  expect(statuses(t)).not.toContain("blocked");
  expect(t.history.at(-1).note).toContain("ab4a6b7 fixed it");
  expect(interjections(cfg).n).toBe(0);
}, 30_000);

test("[spec] a worker that blocks because main already has the fix is settled the same way", async () => {
  const t = await run({ status: "blocked", blockedReason: "Main already has this fix (ab4a6b7), so can you close it?" }, { satisfied: true, note: "yes" });
  expect(t.status).toBe("dropped");
  expect(statuses(t)).not.toContain("blocked");
}, 30_000);

test("[spec] the ticket still blocks, saying what is missing, when the sensor does not confirm it", async () => {
  const t = await run(DONE, { satisfied: false, note: "criterion 1 still fails" });
  expect(t.status).toBe("blocked");
  expect(t.history.at(-1).note).toContain("criterion 1 still fails");
}, 30_000);

test("[spec] without a clear verdict, or when no sensor may check, the ticket blocks", async () => {
  expect((await run(DONE, "no idea")).status).toBe("blocked");
  rmSync(join(base, "sensor.ran"));
  cfg.sensors = [];
  expect((await run(DONE, { satisfied: true })).status).toBe("blocked");
  expect(sensorRan()).toBe(false);
}, 30_000);

test("[spec] a ticket the human wrote, and a real question, still reach the human", async () => {
  expect((await run(DONE, { satisfied: true }, "human")).status).toBe("blocked");
  const q = await run({ status: "blocked", blockedReason: "May biome.json (protected) be changed?" }, { satisfied: true });
  expect(q.status).toBe("blocked");
  expect(q.history.at(-1).note).toBe("May biome.json (protected) be changed?");
  expect(sensorRan()).toBe(false);
}, 30_000);

test("work that landed and was sent back, or a refused tool, is never settled without the human", () => {
  const said = DONE.summary;
  expect(worthConfirming({ source: "sensor-bugs" }, { said })).toBe(true);
  expect(worthConfirming({ source: "sensor-bugs" }, { said, landed: { sha: "abc1234" } })).toBe(false);
  expect(worthConfirming({ source: "sensor-bugs" }, { said: "Permission denied, so I made no changes." })).toBe(false);
});

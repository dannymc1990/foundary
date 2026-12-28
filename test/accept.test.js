// Accepting reviewed tickets (lib/loop.js) from the dashboard's own process: it must keep answering
// while a checkout is set up. Uses a throwaway repo. Run with: bun test ./test/accept.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaults } from "../lib/config";
import { git } from "../lib/git";
import { accept } from "../lib/loop";
import { create, get, save, setStatus } from "../lib/queue";
import { sleep } from "../lib/util";

const env = { FACTORY_ROOT: process.env.FACTORY_ROOT, FACTORY_STATE: process.env.FACTORY_STATE };
let base;
let root;
let cfg;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "factory-accept-"));
  root = join(base, "repo");
  mkdirSync(root);
  process.env.FACTORY_ROOT = root;
  process.env.FACTORY_STATE = join(base, "state");
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
  cfg = structuredClone(defaults);
  cfg.mainBranch = "main";
  cfg.worktreesDir = "../worktrees";
  cfg.gate.lint = null;
  cfg.gate.typecheck = null;
  // stands in for a slow install, and records when each one starts and ends
  cfg.worktreeSetup = [`echo start >> ../../setups.txt; sleep 0.7; echo end >> ../../setups.txt`];
});

afterEach(() => {
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A ticket in review, with one committed text file on its branch. */
function reviewed(name) {
  const t = create({ title: name, kind: "bug", acceptance: ["it works"] }, "human");
  t.branch = `factory/${t.id}`;
  git(["checkout", "-qb", t.branch]);
  writeFileSync(join(root, `${name}.txt`), `${name}\n`);
  git(["add", "-A"]);
  git(["commit", "-qm", name]);
  git(["checkout", "-q", "main"]);
  save(t);
  setStatus(t, "review", "ready");
  return t;
}
const setups = () => (existsSync(join(base, "setups.txt")) ? readFileSync(join(base, "setups.txt"), "utf8").trim().split(/\s+/) : []);

test("[spec] the process stays responsive while accepted tickets are set up, one at a time, and merged", async () => {
  const [a, b] = [reviewed("one"), reviewed("two")];
  // turns the process got while each setup was running: none when the setup blocks it
  const turns = [0, 0];
  const timer = setInterval(() => {
    const done = setups();
    if (done.at(-1) === "start") turns[(done.length - 1) / 2]++;
  }, 10);
  try {
    await Promise.all([accept(cfg, a), accept(cfg, b)]);
  } finally {
    clearInterval(timer);
  }
  expect(Math.min(...turns)).toBeGreaterThan(3);
  expect(setups()).toEqual(["start", "end", "start", "end"]);
  for (const t of [a, b]) {
    expect(get(t.id).status).toBe("verify");
    expect(existsSync(join(base, "worktrees", t.id))).toBe(false);
    expect(git(["rev-parse", "--verify", "--quiet", t.branch]).code).not.toBe(0);
  }
  expect(existsSync(join(root, "one.txt")) && existsSync(join(root, "two.txt"))).toBe(true);
}, 30_000);

test("[spec] a ticket dropped while it waits for its turn is not merged", async () => {
  const [a, b] = [reviewed("one"), reviewed("two")];
  const first = accept(cfg, a);
  const second = accept(cfg, b).catch((e) => e);
  await sleep(50);
  setStatus(get(b.id), "dropped", "dropped by human");
  await first;
  expect((await second).message).toContain("not waiting for review");
  expect(get(b.id).status).toBe("dropped");
  expect(existsSync(join(root, "two.txt"))).toBe(false);
}, 30_000);

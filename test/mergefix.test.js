// Merging finished work when main moved (lib/loop.js): conflicts, new dependencies, blocked workers.
// Uses a throwaway repo and a stand-in agent. Run with: bun test ./test/mergefix.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaults } from "../lib/config";
import { git } from "../lib/git";
import { accept, work } from "../lib/loop";
import { create, get, save, setStatus } from "../lib/queue";

const KEYS = ["FACTORY_ROOT", "FACTORY_STATE", "FACTORY_HARNESS"];
const env = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let base;
let root;
let cfg;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "factory-mergefix-"));
  root = join(base, "repo");
  mkdirSync(root);
  process.env.FACTORY_ROOT = root;
  process.env.FACTORY_STATE = join(base, "state");
  delete process.env.FACTORY_HARNESS;
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  git(["config", "core.autocrlf", "false"]);
  cpSync(join(import.meta.dir, "../.agents/agents"), join(root, ".agents/agents"), { recursive: true });
  put("a.txt", "one\ntwo\n");
  put("package.json", "{}\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
  cfg = structuredClone(defaults);
  cfg.mainBranch = "main";
  cfg.mergeMode = "auto";
  cfg.worktreesDir = "../worktrees";
  cfg.worktreeSetup = ["echo x >> ../../setups.txt"];
  cfg.gate.lint = null;
  cfg.gate.typecheck = null;
});

afterEach(() => {
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const put = (f, text) => writeFileSync(join(root, f), text);
const show = (f) => readFileSync(join(root, f), "utf8");
const count = (f) => (existsSync(join(base, f)) ? readFileSync(join(base, f), "utf8").trim().split(/\s+/).length : 0);

/** The stand-in agent: runs `body` in its worktree (the prompt is in `prompt`), then replies with `reply`. */
function agent(body, reply = { status: "done", summary: "did it" }) {
  const file = join(base, "agent.js");
  writeFileSync(
    file,
    `import { appendFileSync, writeFileSync } from "node:fs";
const prompt = await Bun.stdin.text();
appendFileSync(import.meta.dir + "/agents.txt", "x\\n");
writeFileSync(import.meta.dir + "/prompt.txt", prompt);
${body}
console.log("Final report: " + ${JSON.stringify(JSON.stringify(reply))});`,
  );
  const slot = { harness: "fake", args: `"${file.replaceAll("\\", "/")}"` };
  cfg.harness.harnesses = [{ name: "fake", exe: process.execPath }];
  cfg.harness.assign = { coding: slot, visual: slot, qa: slot };
}

/** A ticket in review whose branch changes `mine`, on a main that has since changed `theirs`. */
function behind(mine, theirs) {
  const t = create({ title: "x", kind: "chore", acceptance: ["it works"] }, "human");
  t.branch = `factory/${t.id}`;
  git(["checkout", "-qb", t.branch]);
  for (const [f, s] of Object.entries(mine)) put(f, s);
  git(["add", "-A"]);
  git(["commit", "-qm", `factory(${t.id}): x`]);
  git(["checkout", "-q", "main"]);
  for (const [f, s] of Object.entries(theirs)) put(f, s);
  git(["add", "-A"]);
  git(["commit", "-qm", "main moved"]);
  save(t);
  setStatus(t, "review", "ready");
  return t;
}
const CONFLICT = [{ "a.txt": "one\nmine\n" }, { "a.txt": "one\ntheirs\n" }];

test("[spec] a conflict with main is resolved by a worker and the ticket merges", async () => {
  agent(`writeFileSync("a.txt", "one\\ntheirs and mine\\n");`);
  const t = behind(...CONFLICT);
  await accept(cfg, t);
  expect(get(t.id).status).toBe("verify");
  expect(show("a.txt")).toBe("one\ntheirs and mine\n");
}, 30_000);

test("[spec] finished work whose conflict wasn't resolved merges on the next attempt, with nothing new to change", async () => {
  agent(""); // leaves the conflict markers in place
  const t = behind(...CONFLICT);
  await accept(cfg, t);
  expect(get(t.id)).toMatchObject({ status: "open", handedBack: true });
  expect(show("a.txt")).toBe("one\ntheirs\n");
  // the next attempt: a worker with nothing to add, then one that resolves the conflict
  agent(`if (prompt.includes("resolve a rebase conflict")) writeFileSync("a.txt", "one\\nboth\\n");`);
  await work(cfg, get(t.id));
  expect(get(t.id).status).toBe("verify");
  expect(get(t.id).handedBack).toBeUndefined();
  expect(show("a.txt")).toBe("one\nboth\n");
}, 30_000);

test("[spec] dependencies are installed again after a rebase only when main changed them", async () => {
  agent("");
  const plain = behind({ "b.txt": "b\n" }, { "c.txt": "c\n" });
  await accept(cfg, plain);
  expect(get(plain.id).status).toBe("verify");
  expect(count("setups.txt")).toBe(1);
  const deps = behind({ "d.txt": "d\n" }, { "package.json": '{ "dependencies": {} }\n' });
  await accept(cfg, deps);
  expect(get(deps.id).status).toBe("verify");
  expect(count("setups.txt")).toBe(3);
}, 30_000);

test("[spec] a worker that says it is blocked on the after-rebase gate is not asked again: the human is", async () => {
  agent("", { status: "blocked", blockedReason: "Which port should it use?" });
  cfg.gate.typecheck = "exit 1";
  const t = behind({ "b.js": "// b\n" }, { "c.txt": "c\n" });
  await accept(cfg, t);
  expect(get(t.id).status).toBe("blocked");
  expect(get(t.id).history.at(-1).note).toBe("Which port should it use?");
  expect(count("agents.txt")).toBe(1);
}, 30_000);

test("[spec] what the gate's own fixer changes after a rebase is part of the merge", async () => {
  agent("");
  cfg.gate.lint = "! grep -l UGLY {files}";
  cfg.standards.fileFix = "sed -i 's/UGLY/pretty/' {file}";
  const t = behind({ "b.js": "// UGLY\n" }, { "c.txt": "c\n" });
  await accept(cfg, t);
  expect(get(t.id).status).toBe("verify");
  expect(show("b.js")).toBe("// pretty\n");
  expect(count("agents.txt")).toBe(0);
}, 30_000);

test("[spec] the package's own rules reach a worker, after a repo's older context that contradicts them", async () => {
  agent(`writeFileSync("new.txt", "x");`);
  mkdirSync(join(root, ".agents/context"), { recursive: true });
  put(".agents/context/common.md", "- Try `git rebase main` once.\n");
  const t = create({ title: "x", kind: "chore", acceptance: ["it works"] }, "human");
  await work(cfg, t);
  const prompt = readFileSync(join(base, "prompt.txt"), "utf8");
  expect(prompt).toContain("Never rebase");
  expect(prompt.indexOf("Never rebase")).toBeGreaterThan(prompt.indexOf("Try `git rebase main`"));
}, 30_000);

test("[spec] a worker is told what landed in its area since the ticket was filed", async () => {
  agent(`writeFileSync("src/new.txt", "x");`);
  mkdirSync(join(root, "src"));
  const t = create({ title: "x", kind: "chore", area: ["src/**"], acceptance: ["it works"] }, "human");
  t.createdAt = new Date(Date.now() - 60_000).toISOString();
  save(t);
  put("src/fix.txt", "fixed\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "someone fixed it"]);
  put("other.txt", "x\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "unrelated area commit"]);
  await work(cfg, get(t.id));
  const prompt = readFileSync(join(base, "prompt.txt"), "utf8");
  expect(prompt).toContain("someone fixed it");
  expect(prompt).not.toContain("unrelated area commit");
}, 30_000);

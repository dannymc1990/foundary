// Merging finished work when main moved (lib/loop.js): conflicts, new dependencies, blocked workers.
// Uses a throwaway repo and a stand-in agent. Run with: bun test ./test/mergefix.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaults } from "../lib/config";
import { createWorktree, git, removeWorktree } from "../lib/git";
import { accept, sync, work } from "../lib/loop";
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

const savedRefs = (id) => git(["for-each-ref", "--format=%(objectname)", `refs/foundary/saved/${id}`]).out.trim().split("\n").filter(Boolean);
const ticket = () => create({ title: "x", kind: "chore", acceptance: ["it works"] }, "human");

test("[spec] a blocked worker's files are kept, and a retry with nothing left to do merges them", async () => {
  agent(`writeFileSync("a.txt", "edited\\n"); writeFileSync("new.txt", "new\\n");`, { status: "blocked", blockedReason: "No Godot here" });
  const t = ticket();
  await work(cfg, t);
  expect(get(t.id)).toMatchObject({ status: "blocked", unfinished: true });
  expect(get(t.id).history.at(-1).note).toStartWith("No Godot here\n");
  expect(git(["show", `${get(t.id).resume}:new.txt`]).out).toBe("new\n");
  agent("");
  await work(cfg, get(t.id));
  expect(readFileSync(join(base, "prompt.txt"), "utf8")).toContain("Continuing unfinished work");
  expect(get(t.id).status).toBe("verify");
  expect(get(t.id).unfinished).toBeUndefined();
  expect(show("a.txt") + show("new.txt")).toBe("edited\nnew\n");
}, 30_000);

test("[spec] a worker that is blocked before it changed anything leaves nothing to continue from", async () => {
  agent("", { status: "blocked", blockedReason: "Which port?" });
  const t = ticket();
  await work(cfg, t);
  expect(get(t.id).resume).toBeUndefined();
  expect(get(t.id).history.at(-1).note).toBe("Which port?");
  expect(savedRefs(t.id)).toEqual([]);
}, 30_000);

test("[spec] a restart keeps the files of the workers it interrupts", async () => {
  const t = ticket();
  const wt = await createWorktree(cfg, t.id);
  writeFileSync(join(wt, "new.txt"), "half done\n");
  setStatus(t, "claimed", "picked up");
  await sync(cfg, { releaseClaims: true });
  expect(existsSync(wt)).toBe(false);
  expect(get(t.id)).toMatchObject({ status: "open", unfinished: true });
  expect(git(["show", `${get(t.id).resume}:new.txt`]).out).toBe("half done\n");
}, 30_000);

test("[spec] work that fails the gate can still be recovered after the ticket's branch is reset", async () => {
  agent(`writeFileSync("b.js", "// b\\n");`);
  cfg.gate.typecheck = "exit 1";
  cfg.gate.retries = 0;
  const t = ticket();
  await work(cfg, t);
  expect(get(t.id).status).toBe("open");
  await createWorktree(cfg, t.id); // the next attempt starts from main again
  expect(savedRefs(t.id)).toHaveLength(1);
  expect(git(["show", `${savedRefs(t.id)[0]}:b.js`]).out).toBe("// b\n");
}, 30_000);

test("[spec] a checkout whose work can't be saved is not deleted", async () => {
  const t = ticket();
  const wt = await createWorktree(cfg, t.id);
  writeFileSync(join(wt, "new.txt"), "precious\n");
  const lock = join(git(["rev-parse", "--absolute-git-dir"], wt).out.trim(), "index.lock");
  writeFileSync(lock, "");
  expect(await removeWorktree(cfg, t.id)).toBe(false);
  await expect(createWorktree(cfg, t.id)).rejects.toThrow("still there");
  expect(readFileSync(join(wt, "new.txt"), "utf8")).toBe("precious\n");
  rmSync(lock);
  expect(await removeWorktree(cfg, t.id)).toBe(true);
  expect(savedRefs(t.id)).toHaveLength(1);
}, 30_000);

test("[spec] retry --from merges the named work as it is when nothing is left to change", async () => {
  const t = ticket();
  git(["checkout", "-qb", "recovered"]);
  put("new.txt", "recovered\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "recovered work"]);
  git(["checkout", "-q", "main"]);
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../cli.js"), "retry", t.id, "--from", "recovered"], { cwd: root, env: process.env });
  expect(r.exitCode).toBe(0);
  agent("");
  await work(cfg, get(t.id));
  expect(get(t.id).status).toBe("verify");
  expect(show("new.txt")).toBe("recovered\n");
}, 30_000);

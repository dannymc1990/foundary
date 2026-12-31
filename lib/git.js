// Git plumbing: one worktree per ticket, changed-file lists, merging.
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { worktreesDir } from "./config";
import { ensureDir, repoRoot, run, runAsync, shAsync } from "./util";

export function git(args, cwd = repoRoot()) {
  return run(["git", ...args], { cwd });
}

/** For git commands that write or delete a whole checkout: they take seconds, and the dashboard must keep answering. */
export function gitAsync(args, cwd = repoRoot()) {
  return runAsync(["git", ...args], { cwd });
}

export function head(cwd = repoRoot()) {
  return git(["rev-parse", "HEAD"], cwd).out.trim();
}

export function branchOf(id) {
  return `factory/${id}`;
}

/**
 * Create (or reset) the worktree for a ticket. By default the branch starts fresh from main; with
 * `from` (a commit — a rejected attempt the human wants fixed, not redone) it starts there and is
 * rebased onto main, staying on its old base if that conflicts (accept rebases again anyway).
 */
export async function createWorktree(cfg, id, from) {
  const base = ensureDir(worktreesDir(cfg));
  const path = join(base, id);
  if (existsSync(path) && !(await removeWorktree(cfg, id))) throw new Error(`${path} is still there: its work could not be saved, or a file in it is in use`);
  const start = from && git(["rev-parse", "--verify", "--quiet", `${from}^{commit}`]).code === 0 ? from : cfg.mainBranch;
  const r = await gitAsync(["worktree", "add", "-B", branchOf(id), path, start]);
  if (r.code !== 0) throw new Error(`git worktree add failed: ${r.err}`);
  if (start !== cfg.mainBranch) await rebaseOnMain(path, cfg.mainBranch);
  await setupWorktree(cfg, path);
  return path;
}

/**
 * Install what the gate needs (dependencies) in a worktree. Every worktree the gate runs in needs
 * this, not only a worker's: without node_modules the lint and test commands cannot even start,
 * which the gate would report as lint and test failures.
 */
export async function setupWorktree(cfg, path) {
  for (const cmd of cfg.worktreeSetup) {
    const s = await shAsync(cmd, { cwd: path });
    if (s.code !== 0) throw new Error(`worktree setup "${cmd}" failed:\n${s.out.slice(-1500)}`);
  }
}

/** Where saved work stays findable, whatever happens to the ticket's branch: `git for-each-ref refs/foundary/saved`. */
const SAVED_REFS = "refs/foundary/saved";

/**
 * Commit whatever a worker left in a ticket's worktree and pin it with a ref of its own, since the ticket's
 * branch is reset or deleted later. Returns the commit, or null when there is nothing main doesn't have.
 * Throws when there is work it can't save.
 */
export function saveWork(cfg, id) {
  const path = join(worktreesDir(cfg), id);
  // No checkout, or what an earlier removal left behind (see removeWorktree): that was saved back then.
  if (!existsSync(join(path, ".git")) || git(["rev-parse", "--git-dir"], path).code !== 0) return null;
  commitAll(path, `factory(${id}): unfinished work, saved before its checkout was removed`);
  const left = git(["status", "--porcelain"], path);
  if (left.code !== 0 || left.out.trim()) throw new Error(`could not commit the work in ${path}`);
  const tip = head(path);
  if (git(["merge-base", "--is-ancestor", tip, cfg.mainBranch]).code === 0) return null;
  const r = git(["update-ref", `${SAVED_REFS}/${id}/${tip.slice(0, 12)}`, tip]);
  if (r.code !== 0) throw new Error(`could not pin the work in ${path}: ${r.err}`);
  return tip;
}

/**
 * Remove a ticket's worktree, saving its work first; if that fails, the worktree stays and this returns
 * false. Also make sure its folder is really gone. `git worktree remove` can
 * fail part-way (on Windows a file in node_modules is often still held open for a moment), which
 * leaves a folder git no longer knows about and makes the next `git worktree add` fail with
 * "already exists". So delete whatever is left, retrying while files are locked.
 */
export async function removeWorktree(cfg, id) {
  const path = join(worktreesDir(cfg), id);
  try {
    saveWork(cfg, id);
  } catch (e) {
    console.error(`${id}: keeping its checkout: ${e.message}`);
    return false;
  }
  await gitAsync(["worktree", "remove", "--force", path]);
  if (existsSync(path)) {
    try {
      await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {}
  }
  git(["worktree", "prune"]);
  return !existsSync(path);
}

/** Files changed relative to the merge-base with main, plus untracked files. */
export function changedFiles(cwd, base, opts = {}) {
  if (opts.staged) {
    return git(["diff", "--cached", "--name-only", "--diff-filter=ACMR"], cwd)
      .out.split("\n")
      .filter(Boolean);
  }
  const mb = git(["merge-base", base, "HEAD"], cwd).out.trim() || base;
  const tracked = git(["diff", "--name-only", "--diff-filter=ACMR", mb], cwd).out.split("\n");
  const untracked = git(["ls-files", "--others", "--exclude-standard"], cwd).out.split("\n");
  return [...new Set([...tracked, ...untracked].filter(Boolean))];
}

/** Files deleted relative to main (needed for protected-path checks). */
export function deletedFiles(cwd, base) {
  const mb = git(["merge-base", base, "HEAD"], cwd).out.trim() || base;
  return git(["diff", "--name-only", "--diff-filter=D", mb], cwd).out.split("\n").filter(Boolean);
}

/** Unified diff (added/removed lines) relative to main, including untracked files. */
export function diffText(cwd, base, opts = {}) {
  if (opts.staged) return git(["diff", "--cached", "-U0"], cwd).out;
  const mb = git(["merge-base", base, "HEAD"], cwd).out.trim() || base;
  let out = git(["diff", "-U0", mb], cwd).out;
  for (const f of git(["ls-files", "--others", "--exclude-standard"], cwd).out.split("\n").filter(Boolean)) {
    out += `\n+++ b/${f}\n${git(["diff", "--no-index", "-U0", "/dev/null", f], cwd)
      .out.split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .join("\n")}`;
  }
  return out;
}

/** Status (A/M/D) of each changed file vs main — used for test-churn metrics. */
export function nameStatus(cwd, base) {
  const mb = git(["merge-base", base, "HEAD"], cwd).out.trim() || base;
  return git(["diff", "--name-status", mb], cwd)
    .out.split("\n")
    .filter(Boolean)
    .map((l) => {
      const [status, ...rest] = l.split("\t");
      return { status: status[0], file: rest[rest.length - 1] };
    });
}

export function commitAll(cwd, message) {
  git(["add", "-A"], cwd);
  if (git(["diff", "--cached", "--quiet"], cwd).code === 0) return false;
  const r = git(["commit", "--no-verify", "-m", message], cwd);
  return r.code === 0;
}

/** The commit on `main` that carries a ticket's work (`factory(<id>): …`), or null if none has landed. */
export function landedCommit(id, main) {
  const r = git(["log", main, "-n", "1", "-F", `--grep=factory(${id}):`, "--format=%h%x09%cI%x09%s"]);
  const [sha, at, subject] = (r.code === 0 ? r.out.trim().split("\n")[0] : "").split("\t");
  return sha ? { sha, at, subject } : null;
}

/** Every ticket with a `factory(<id>):` commit on `main` → its first such commit, in one git call. */
export function landedTickets(main) {
  const r = git(["log", main, "--format=%h%x09%cI%x09%s", "--grep=^factory(t-"]);
  const out = new Map();
  for (const line of r.out.split("\n")) {
    const [sha, at, subject = ""] = line.split("\t");
    const id = subject.match(/^factory\((t-[a-z0-9]+)\):/)?.[1];
    if (id) out.set(id, { sha, at }); // newest first, so the last write is the first landing
  }
  return out;
}

/** Commits on `main` since `since` that touched any of `area` (paths or globs), newest first: [{ sha, subject }]. */
export function commitsSince(main, since, area, limit = 8) {
  if (!area.length) return [];
  const specs = area.map((a) => (/[*?[]/.test(a) ? `:(glob)${a}` : a));
  const r = git(["log", main, `--since=${since}`, "-n", String(limit), "--format=%h%x09%s", "--", ...specs]);
  if (r.code !== 0) return [];
  return r.out
    .split("\n")
    .filter(Boolean)
    .map((l) => ({ sha: l.split("\t")[0], subject: l.split("\t").slice(1).join("\t") }));
}

const MANIFEST = /(^|\/)(package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/;

/** Did what gets installed (a package.json or a lockfile) change between two commits? */
export function depsChanged(cwd, from, to = "HEAD") {
  return git(["diff", "--name-only", from, to], cwd).out.split("\n").some((f) => MANIFEST.test(f.trim()));
}

/** Does this checkout have commits that `main` doesn't? */
export function aheadOfMain(cwd, main) {
  return Number(git(["rev-list", "--count", `${main}..HEAD`], cwd).out.trim()) > 0;
}

export function isMerged(branch, main) {
  if (git(["rev-parse", "--verify", "--quiet", branch]).code !== 0) return true; // deleted after merge
  return git(["merge-base", "--is-ancestor", branch, main]).code === 0;
}

/** Rebase a worktree branch onto main. Returns false (and aborts) on conflict. */
export async function rebaseOnMain(cwd, main) {
  const r = await gitAsync(["rebase", main], cwd);
  if (r.code !== 0) {
    git(["rebase", "--abort"], cwd);
    return false;
  }
  return true;
}

// ---- a rebase that stops on conflict and is resolved in place (see autoMerge in loop.js)

/** Is a rebase stopped in this worktree? */
export function rebasing(cwd) {
  // resolve, not join: git answers with an absolute path in a linked worktree (every ticket's), a relative one in the main checkout
  return ["rebase-merge", "rebase-apply"].some((d) =>
    existsSync(resolve(cwd, git(["rev-parse", "--git-path", d], cwd).out.trim())),
  );
}

/** Files git still lists as unmerged. */
export function conflictedFiles(cwd) {
  return git(["diff", "--name-only", "--diff-filter=U"], cwd)
    .out.split("\n")
    .map((f) => f.trim())
    .filter(Boolean);
}

/** Files that still hold a conflict marker line. */
export function filesWithMarkers(cwd, files) {
  if (!files.length) return [];
  const r = git(["grep", "-l", "--no-index", "-E", "^(<<<<<<<|>>>>>>>)( |$)", "--", ...files], cwd);
  return r.out.split("\n").map((f) => f.trim()).filter(Boolean);
}

/**
 * Stage everything and move a stopped rebase on: `--continue`, or `--skip` when the resolution left
 * nothing to commit (the commit's change is already on main). Never opens an editor.
 */
export function stepRebase(cwd) {
  git(["add", "-A"], cwd);
  const empty = git(["diff", "--cached", "--quiet"], cwd).code === 0;
  return git(["-c", "core.editor=true", "rebase", empty ? "--skip" : "--continue"], cwd);
}

/** Has `main` moved past the point this branch was based on? */
export function behindMain(cwd, main) {
  return git(["merge-base", "--is-ancestor", main, "HEAD"], cwd).code !== 0;
}

/** Fast-forward main to a branch. Main must be checked out in the factory's own clone. */
export function fastForwardMain(cfg, branch) {
  const root = repoRoot();
  const current = git(["rev-parse", "--abbrev-ref", "HEAD"], root).out.trim();
  if (current !== cfg.mainBranch) return { ok: false, why: `repo is on ${current}, not ${cfg.mainBranch}` };
  const r = git(["merge", "--ff-only", branch], root);
  if (r.code !== 0) return { ok: false, why: r.err.trim() || r.out.trim() };
  if (cfg.pushRemote) git(["push", cfg.pushRemote, cfg.mainBranch], root);
  return { ok: true };
}

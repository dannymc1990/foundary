// Front door to the scribe. A deterministic cache answers repeat questions for free;
// only misses wake the scribe. Every question is logged — the monitor learns from them.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent } from "./runner";
import { worktreesDir } from "./config";
import { commitAll, git, gitAsync, setupWorktree } from "./git";
import { event } from "./metrics";
import { ensureDir, FACTORY_DIR, readText, repoRoot, run, similarity, sleep, STATE_DIR, stateDir } from "./util";

export const SCRIBE_BRANCH = "factory/scribe";

export function scribeWorktree(cfg) {
  return join(worktreesDir(cfg), "_scribe");
}

/** The scribe works in its own worktree so atlas/stamps edits are serialised and never collide. */
export async function ensureScribeWorktree(cfg) {
  const path = scribeWorktree(cfg);
  ensureDir(worktreesDir(cfg));
  if (!existsSync(path)) {
    const hasBranch = git(["rev-parse", "--verify", "--quiet", SCRIBE_BRANCH]).code === 0;
    const r = hasBranch
      ? await gitAsync(["worktree", "add", path, SCRIBE_BRANCH])
      : await gitAsync(["worktree", "add", "-b", SCRIBE_BRANCH, path, cfg.mainBranch]);
    if (r.code !== 0) throw new Error(`could not create scribe worktree: ${r.err}`);
  }
  // bring in the latest code so answers describe main as it is
  const m = git(["merge", "--no-edit", "-q", cfg.mainBranch], path);
  if (m.code !== 0) git(["merge", "--abort"], path);
  // the atlas tool runs from this checkout's node_modules: install when it is missing or another version
  const installed = (root) => readText(join(root, FACTORY_DIR, "package.json"));
  if (!installed(path) || installed(path) !== installed(repoRoot())) await setupWorktree(cfg, path);
  return path;
}

async function withLock(cfg, fn) {
  const dir = join(stateDir(), "locks");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "scribe");
  const start = Date.now();
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), JSON.stringify({ pid: process.pid, t: Date.now() }));
      break;
    } catch (e) {
      // only an existing lock means "someone else has it": any other error (EPERM inside a sandboxed
      // agent's shell) would otherwise look stale forever and spin here without reaching the timeout
      if (e?.code !== "EEXIST") throw new Error(`cannot take the scribe lock at ${lock}: ${e?.code ?? e}`);
      let stale = false;
      try {
        const o = JSON.parse(readFileSync(join(lock, "owner"), "utf8"));
        stale = Date.now() - o.t > cfg.scribe.lockTimeoutMs || !alive(o.pid);
      } catch {
        stale = Date.now() - start > 5000;
      }
      if (stale) rmSync(lock, { recursive: true, force: true });
      else if (Date.now() - start > cfg.scribe.lockTimeoutMs)
        throw new Error("timed out waiting for the scribe");
      else await sleep(2000);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * @typedef {{ q: string; answer: string; pages: string[]; t: string }} Cached
 */

function cachePath() {
  return join(stateDir(), "answers.jsonl");
}

function loadCache() {
  const p = cachePath();
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((c) => !!c);
}

/**
 * True when every atlas page still matches the files it covers. Goes through the repo's
 * `atlas` script, so a project with its own atlas tool keeps using it.
 */
function pagesFresh(cwd, pages) {
  if (!pages.length) return false;
  const r = run(["bun", "run", "--silent", "atlas", "check", ...pages], { cwd });
  return r.code === 0 && !/^\s*stale\b/m.test(r.out);
}

const TRAILER =
  "\n\n---\nWhen you are done, end your reply with exactly these two lines:\nATLAS: <comma-separated atlas pages (tier/name) your answer rests on, or none>\nCONFIDENCE: <answered | partial | unknown>";

/** The closest cached answer whose atlas pages are still fresh, or null. */
function cached(cfg, question, asker) {
  let best = null;
  let bestScore = 0;
  for (const c of loadCache()) {
    const s = similarity(c.q, question);
    if (s > bestScore) {
      best = c;
      bestScore = s;
    }
  }
  if (!best || bestScore < cfg.scribe.cacheThreshold) return null;
  const cwd = existsSync(scribeWorktree(cfg)) ? scribeWorktree(cfg) : repoRoot();
  if (!pagesFresh(cwd, best.pages)) return null;
  const score = Number(bestScore.toFixed(2));
  event({ type: "ask", question, asker, hit: true, similarTo: best.q, score, confidence: "answered", pages: best.pages });
  return { answer: best.answer, pages: best.pages, similarTo: best.q, score };
}

/** Files the scribe has changed in its worktree and not yet committed. */
function pendingChanges(cwd) {
  return git(["status", "--porcelain", "--untracked-files=all"], cwd)
    .out.split("\n")
    .map((l) => l.slice(3).trim())
    .map((f) => (f.includes(" -> ") ? f.split(" -> ")[1] : f).replace(/^"|"$/g, ""))
    .filter(Boolean);
}

/** Atlas and FAQ pages among changed files; the generated indexes and stamps don't count. */
export function learnedFiles(changed, atlasDir = null) {
  const prefixes = atlasDir
    ? [`${atlasDir.replace(/\/+$/, "")}/`]
    : [".agents/atlas/", ".claude/atlas/"];
  const isAtlas = (f) => prefixes.some((p) => f.startsWith(p)) && !/(^|\/)(README\.md|stamps\.json)$/.test(f);
  return {
    atlasChanged: changed.filter(isAtlas),
    faqChanged: changed.filter((f) => f.startsWith("docs/faqs/") && !f.endsWith("/README.md")),
  };
}

/**
 * @typedef {{
 *   answer: string;
 *   source: "cache" | "known" | "learned";
 *   confidence: string;
 *   pages: string[];
 *   atlasChanged: string[];
 *   faqChanged: string[];
 *   similarTo?: string;
 *   score?: number;
 *   costUsd?: number;
 *   ok: boolean;
 * }} Answer
 *
 * source — `cache`: a fresh cached answer, no agent ran. `known`: the scribe answered from what the
 * atlas and FAQ already held and wrote nothing. `learned`: it had to work the answer out and wrote
 * what it found to the atlas or the FAQ (listed in atlasChanged / faqChanged).
 */

/**
 * Ask the scribe and say where the answer came from.
 * opts.human marks a human question (the scribe files an FAQ for it). opts.cache, default !human,
 * looks the question up in the answer cache first and caches a fresh, confident answer.
 * opts.context is the earlier conversation, sent along for a follow-up; such answers are never
 * cached, since the question alone may not make sense.
 * @returns {Promise<Answer>}
 */
export async function askScribe(cfg, question, opts = {}) {
  const asker = opts.asker ?? process.env.FACTORY_AGENT ?? (opts.human ? "human" : "unknown");
  const useCache = opts.cache ?? !opts.human;
  const fromCache = (hit) => ({ ...hit, source: "cache", confidence: "answered", atlasChanged: [], faqChanged: [], ok: true });

  if (useCache) {
    const hit = cached(cfg, question, asker);
    if (hit) return fromCache(hit);
  }

  return withLock(cfg, async () => {
    // another worker may have asked the same thing while we waited for the lock
    const hit = useCache ? cached(cfg, question, asker) : null;
    if (hit) return fromCache(hit);
    const cwd = await ensureScribeWorktree(cfg);
    const context = opts.context ? `\n\nEarlier in this conversation:\n${opts.context}\n\nThe question above is a follow-up to it.` : "";
    const prompt = `${opts.human ? "Human question: " : `Agent question (from ${asker}): `}${question}${context}${TRAILER}`;
    const r = await runAgent(cfg, cfg.scribe.agent, prompt, { cwd, ticket: opts.ticket ?? process.env.FACTORY_TICKET });
    const text = r.text || `(scribe failed: ${r.error})`;
    const pages = (text.match(/^ATLAS:\s*(.*)$/im)?.[1] ?? "")
      .split(",")
      .map((s) => s.trim().replace(/\.md$/, ""))
      .filter((s) => s && s.toLowerCase() !== "none");
    const confidence = (
      text.match(/^CONFIDENCE:\s*(\w+)/im)?.[1] ?? (r.ok ? "answered" : "unknown")
    ).toLowerCase();
    const answer = text
      .replace(/^(ATLAS|CONFIDENCE):.*$/gim, "")
      .replace(/\n?---\s*$/m, "")
      .trim();

    const { atlasChanged, faqChanged } = learnedFiles(pendingChanges(cwd), cfg.atlas.dir);
    if (commitAll(cwd, `scribe: ${opts.human ? "faq" : "atlas"} — ${question.slice(0, 60)}`))
      event({ type: "scribe_commit", question });
    if (useCache && !opts.context && r.ok && confidence === "answered" && pages.length)
      appendFileSync(
        cachePath(),
        `${JSON.stringify({ q: question, answer, pages, t: new Date().toISOString() })}\n`,
      );
    event({
      type: "ask",
      question,
      asker,
      hit: false,
      confidence,
      pages,
      ok: r.ok,
      costUsd: r.costUsd,
      human: !!opts.human,
    });
    return {
      answer,
      source: atlasChanged.length || faqChanged.length ? "learned" : "known",
      confidence,
      pages,
      atlasChanged,
      faqChanged,
      costUsd: r.costUsd,
      ok: !!r.ok,
    };
  });
}

/** Ask the scribe; the answer as text, for the CLI and agents. */
export async function ask(cfg, question, opts = {}) {
  const a = await askScribe(cfg, question, opts);
  return a.source === "cache" ? `${a.answer}\n\n(cached answer — atlas pages ${a.pages.join(", ")} verified fresh)` : a.answer;
}

// The ask relay. Antigravity confines the commands its agents run to their workspace: no file outside
// it (the factory state, the scribe lock, ~/.claude where Claude Code keeps its login) and no localhost
// network. So `bun foundary ask` run by an agy agent cannot reach the scribe itself. Instead it drops the
// question in a folder inside the agent's workspace, and the factory process that started the agent
// (outside the sandbox) answers it there.

/** Env var naming the relay folder; set only for agents whose commands run sandboxed. */
export const ASK_DIR_ENV = "FACTORY_ASK_DIR";
const RELAY_PICKUP_MS = 60_000;
const RELAY_ANSWER_MS = 15 * 60_000;

/** The relay folder for an agent working in `cwd` (.foundary/ is gitignored, so it never lands in a diff). */
export function askDirFor(cwd) {
  return join(cwd, STATE_DIR, "ask");
}

function writeAtomic(path, text) {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

/**
 * Answer relayed questions in `dir` until the returned stop function is called. Runs in the factory
 * process; questions are answered one at a time (the scribe takes them one at a time anyway).
 */
export function serveAsks(cfg, dir, ticket, answer = (q, o) => ask(cfg, q, o)) {
  ensureDir(dir);
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const f of readdirSync(dir).filter((n) => n.endsWith(".q.json"))) {
        const id = f.slice(0, -".q.json".length);
        let req;
        try {
          req = JSON.parse(readFileSync(join(dir, f), "utf8"));
        } catch {
          continue; // half-written: next tick
        }
        rmSync(join(dir, f), { force: true });
        writeFileSync(join(dir, `${id}.taken`), "");
        let out;
        try {
          out = { ok: true, text: await answer(String(req.question ?? ""), { asker: req.asker, ticket }) };
        } catch (e) {
          out = { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
        writeAtomic(join(dir, `${id}.a.json`), JSON.stringify(out));
      }
    } catch {
      // the folder went away with its worktree: nothing left to answer
    } finally {
      busy = false;
    }
  }, 1000);
  return () => clearInterval(timer);
}

/** The agent's side: hand the question to the factory through `dir` and wait for the answer. */
export async function askThroughRelay(dir, question, asker) {
  ensureDir(dir);
  const id = `${Date.now()}-${process.pid}`;
  const q = join(dir, `${id}.q.json`);
  const a = join(dir, `${id}.a.json`);
  const taken = join(dir, `${id}.taken`);
  writeAtomic(q, JSON.stringify({ question, asker }));
  const start = Date.now();
  for (;;) {
    if (existsSync(a)) {
      const out = JSON.parse(readFileSync(a, "utf8"));
      for (const p of [a, taken]) rmSync(p, { force: true });
      if (!out.ok) throw new Error(`the scribe could not answer: ${out.error}`);
      return out.text;
    }
    const waited = Date.now() - start;
    if (!existsSync(taken) && waited > RELAY_PICKUP_MS) {
      rmSync(q, { force: true });
      throw new Error("no factory process picked the question up (is `bun foundary run` running?); carry on without the scribe");
    }
    if (waited > RELAY_ANSWER_MS) throw new Error("the scribe took over 15 minutes to answer; carry on without it");
    await sleep(1000);
  }
}

/** Run a docs ticket (or any prose task) through the scribe. */
export async function scribeTask(cfg, prompt, ticket) {
  return withLock(cfg, async () => {
    const cwd = await ensureScribeWorktree(cfg);
    const r = await runAgent(cfg, cfg.scribe.agent, prompt, { cwd, ticket });
    commitAll(cwd, `scribe: ${prompt.split("\n")[0].slice(0, 70)}`);
    return r;
  });
}

/** Number of scribe commits not yet on main. */
export function scribeAhead(cfg) {
  if (git(["rev-parse", "--verify", "--quiet", SCRIBE_BRANCH]).code !== 0) return 0;
  return Number(git(["rev-list", "--count", `${cfg.mainBranch}..${SCRIBE_BRANCH}`]).out.trim()) || 0;
}

/** Merge the scribe's atlas/doc commits into main (auto mode only). */
export function mergeScribe(cfg) {
  if (!scribeAhead(cfg)) return false;
  const root = repoRoot();
  if (git(["rev-parse", "--abbrev-ref", "HEAD"], root).out.trim() !== cfg.mainBranch) return false;
  const r = git(["merge", "--no-edit", "-m", "factory: merge scribe atlas/docs", SCRIBE_BRANCH], root);
  if (r.code !== 0) {
    git(["merge", "--abort"], root);
    return false;
  }
  if (cfg.pushRemote) git(["push", cfg.pushRemote, cfg.mainBranch], root);
  return true;
}

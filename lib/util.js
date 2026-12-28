// Small shared helpers: paths, shell, JSON files, text similarity and parsing.
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Run a command (argv form) synchronously. Never throws. */
export function run(argv, opts = {}) {
  let p;
  try {
    p = Bun.spawnSync(argv, {
      windowsHide: true,
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdin: opts.input !== undefined ? new TextEncoder().encode(opts.input) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    // e.g. executable not found on PATH
    return { code: 127, out: "", err: e instanceof Error ? e.message : String(e) };
  }
  return {
    code: p.exitCode ?? 1,
    out: p.stdout ? new TextDecoder().decode(p.stdout) : "",
    err: p.stderr ? new TextDecoder().decode(p.stderr) : "",
  };
}

let shPath;
/**
 * The POSIX shell to run command strings with. On Windows `sh` is often not on PATH outside Git Bash
 * (PowerShell and cmd only get Git\cmd), so fall back to the one that ships with Git.
 */
export function shell() {
  if (shPath) return shPath;
  shPath = Bun.which("sh");
  const git = !shPath && process.platform === "win32" ? Bun.which("git") : null;
  for (let dir = git && dirname(git), i = 0; dir && !shPath && i < 3; dir = dirname(dir), i++) {
    for (const rel of ["bin/sh.exe", "usr/bin/sh.exe"]) {
      if (!shPath && existsSync(join(dir, rel))) shPath = join(dir, rel);
    }
  }
  shPath ??= "sh";
  return shPath;
}

/** Async shell with a timeout, used for long steps (tests, snapshots). */
export async function shAsync(cmd, opts = {}) {
  const p = Bun.spawn([shell(), "-c", cmd], {
    windowsHide: true,
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = opts.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        p.kill();
      }, opts.timeoutMs)
    : null;
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  if (timer) clearTimeout(timer);
  return { code: timedOut ? 124 : code, out: (out + (err ? `\n${err}` : "")).trim(), timedOut };
}

/** `run` without blocking the process, for commands slow enough to freeze the dashboard. Never throws. */
export async function runAsync(argv, opts = {}) {
  try {
    const p = Bun.spawn(argv, {
      windowsHide: true,
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  } catch (e) {
    return { code: 127, out: "", err: e instanceof Error ? e.message : String(e) };
  }
}

/** The main repository root. Inside a worker worktree this is still the main repo. */
const roots = new Map();
export function repoRoot() {
  if (process.env.FACTORY_ROOT) return process.env.FACTORY_ROOT;
  // asked for constantly (every state path goes through here), so ask git once per directory:
  // a process spawn per call froze the dashboard for seconds on Windows
  const cwd = process.cwd();
  if (!roots.has(cwd)) {
    const r = run(["git", "rev-parse", "--show-toplevel"]);
    roots.set(cwd, r.code === 0 ? r.out.trim() : cwd);
  }
  return roots.get(cwd);
}

/** Root of the checkout we are standing in (a worktree or the main repo). */
export function checkoutRoot(cwd = process.cwd()) {
  const r = run(["git", "rev-parse", "--show-toplevel"], { cwd });
  return r.code === 0 ? r.out.trim() : cwd;
}

/** Where the installed package is, relative to the root of the repo that uses it (POSIX, as in git paths and globs). */
export const FACTORY_DIR = "node_modules/foundary";
/** What the monitor and the human write for the agents, per repo: committed there, so not in the package. */
export const CONTEXT_DIR = ".agents/context";
/** All runtime state, relative to the repo root (not in the package: the code and a repo's queue stay apart). Git-ignored. */
export const STATE_DIR = ".foundary";

/** What STATE_DIR was called before; moved to the new name on first use. */
const OLD_STATE_DIR = ".factory";
const hasState = (dir) => ["tickets", "events.jsonl", "loop.json"].some((f) => existsSync(join(dir, f)));

export function stateDir() {
  if (process.env.FACTORY_STATE) return ensureDir(process.env.FACTORY_STATE);
  const root = repoRoot();
  const dir = join(root, STATE_DIR);
  const old = join(root, OLD_STATE_DIR);
  if (existsSync(old) && hasState(old) && !hasState(dir)) return adoptOldState(root, old, dir);
  return ensureDir(dir);
}

/**
 * Move a repo's state from its old folder name and return the folder to use.
 * While a loop or dashboard still runs on the old folder it stays in use, so there is never a second queue.
 */
function adoptOldState(root, old, dir) {
  const live = (name) => {
    try {
      process.kill(Number.parseInt(readFileSync(join(old, name), "utf8"), 10), 0);
      return true;
    } catch {
      return false;
    }
  };
  if (live("loop.pid") || live("ui.pid")) return old;
  try {
    if (existsSync(dir)) {
      // an agent wrote a note there before the move: take it along, so the state itself moves in one rename
      cpSync(dir, old, { recursive: true });
      rmSync(dir, { recursive: true, force: true });
    }
    renameSync(old, dir);
  } catch {
    // another process moved it first, or (Windows) a file in it is open: try again next time
    return hasState(dir) ? dir : old;
  }
  ignoreStateDir(root);
  return dir;
}

/** Add STATE_DIR to the repo's .gitignore, creating the file if needed. Returns whether it changed. */
export function ignoreStateDir(root) {
  const file = join(root, ".gitignore");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.split(/\r?\n/).some((l) => [STATE_DIR, `/${STATE_DIR}`].includes(l.trim().replace(/\/$/, "")))) return false;
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const before = text.trim() ? `${text.trimEnd()}${nl}${nl}` : "";
  writeFileSync(file, `${before}# software factory runtime state${nl}${STATE_DIR}/${nl}`);
  return true;
}

export function ensureDir(p) {
  mkdirSync(p, { recursive: true });
  return p;
}

export function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** Write JSON atomically (temp file + rename) so readers never see half a file. */
export function writeJson(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameOver(tmp, path);
}

// On Windows a rename over a file that another process has open (the dashboard reading it, an
// antivirus or indexer scanning it) fails with EPERM/EBUSY/EACCES for a moment. Retry briefly before
// giving up, so a passing lock can't crash the loop in the middle of bookkeeping.
const LOCKED = new Set(["EPERM", "EBUSY", "EACCES"]);
function renameOver(tmp, path) {
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (e) {
      if (!LOCKED.has(e.code) || i >= 8) {
        rmSync(tmp, { force: true });
        throw e;
      }
      Bun.sleepSync(25 * 2 ** Math.min(i, 4));
    }
  }
}

export function readText(path, fallback = "") {
  return existsSync(path) ? readFileSync(path, "utf8") : fallback;
}

/** Keep the tail of long output: agents pay tokens for every line we show them. */
export function trimOutput(text, maxLines = 60, maxChars = 6000) {
  let lines = text.split("\n");
  let cut = false;
  if (lines.length > maxLines) {
    lines = lines.slice(-maxLines);
    cut = true;
  }
  let s = lines.join("\n");
  if (s.length > maxChars) {
    s = s.slice(-maxChars);
    cut = true;
  }
  return cut ? `…(trimmed)\n${s}` : s;
}

const STOP = new Set(
  "a an the of to in on for and or is are be it this that with how what where why when do does i we you which should can from by at as into".split(
    " ",
  ),
);

export function tokens(text) {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9/_.-]+/g, " ")
      .split(" ")
      .map((w) => w.replace(/^[./_-]+|[./_-]+$/g, ""))
      .filter((w) => w.length > 1 && !STOP.has(w)),
  );
}

/** Jaccard similarity of word sets. Cheap, deterministic, good enough for dedupe. */
export function similarity(a, b) {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

/** Pull the last JSON object out of an agent's final message (fenced or bare). */
export function extractJson(text) {
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const block of fences.reverse()) {
    try {
      return JSON.parse(block);
    } catch {}
  }
  const last = text.lastIndexOf("}");
  for (let start = text.lastIndexOf("{", last); start >= 0; start = text.lastIndexOf("{", start - 1)) {
    try {
      return JSON.parse(text.slice(start, last + 1));
    } catch {}
  }
  return null;
}

/** Minimal frontmatter parser: `key: value` lines and `key:` followed by `  - item` lists. */
export function parseFrontmatter(src) {
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { data: {}, body: src };
  const data = {};
  let listKey = null;
  for (const raw of m[1].split(/\r?\n/)) {
    const item = raw.match(/^\s+-\s+(.*)$/);
    if (item && listKey) {
      data[listKey].push(unquote(item[1].trim()));
      continue;
    }
    const kv = raw.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const [, key, value] = kv;
    if (value === "") {
      data[key] = [];
      listKey = key;
    } else {
      data[key] = unquote(value.trim());
      listKey = null;
    }
  }
  return { data, body: m[2] };
}

function unquote(v) {
  return v.replace(/^["'](.*)["']$/, "$1");
}

/** Comma-separated frontmatter values ("tools: Read, Edit") or a YAML list. */
export function asList(v) {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string")
    return v
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  return [];
}

export function matchesAny(path, globs) {
  return globs.some((g) => new Bun.Glob(g).match(path));
}

export function today() {
  return new Date().toISOString().slice(0, 10);
}

export function abs(p, base = repoRoot()) {
  return resolve(base, p);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

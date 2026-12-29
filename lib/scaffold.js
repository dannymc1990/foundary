// Puts the agents, skills and hooks an install needs into a repo. Run by `postinstall.js` and by `init`.
// A file the repo adapted (the scribe, for one, is meant to be) is left alone unless `force` is set; a copy
// nobody touched since an older version put it there is brought up to date. Hook files are merged: only missing factory entries are added.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CONTEXT_DIR, FACTORY_DIR, ignoreStateDir, readJson, writeJson } from "./util";

/** The package itself, wherever the package manager put it. */
export const PACKAGE_DIR = resolve(import.meta.dir, "..");

export const KIT_DIRS = [".agents/agents", ".agents/skills", ".claude/agents", ".claude/skills"];

/** Every file the kit copies into a repo: { from (absolute), to (relative to the repo root), context (a starter for facts about the repo) }. */
export function kitFiles() {
  const out = [];
  const walk = (from, to) => {
    for (const e of readdirSync(from, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(from, e.name), `${to}/${e.name}`);
      else out.push({ from: join(from, e.name), to: `${to}/${e.name}`, context: to.startsWith(CONTEXT_DIR) });
    }
  };
  for (const d of KIT_DIRS) walk(join(PACKAGE_DIR, d), d);
  walk(join(PACKAGE_DIR, "templates", "context"), CONTEXT_DIR);
  return out;
}

/** A kit file's text, the same whatever line endings git checked it out with. */
export const readKit = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
export const kitHash = (text) => new Bun.CryptoHasher("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 16);

/**
 * @returns {{ created: string[]; updated: string[]; replaced: string[]; differ: string[]; hooks: string[]; ignored: boolean }}
 *   updated: untouched copies of an older release, now this one's
 *   replaced: your versions, overwritten by `force`
 *   differ: your versions, kept
 *   ignored: whether the state folder was added to .gitignore
 */
export function scaffold(root, { force = false } = {}) {
  const history = readJson(join(PACKAGE_DIR, "lib", "kit-history.json"), {});
  const r = { created: [], updated: [], replaced: [], differ: [], hooks: [], ignored: false };
  for (const { from, to, context } of kitFiles()) {
    const dest = join(root, to);
    const exists = existsSync(dest);
    if (exists && (context || readKit(dest) === readKit(from))) continue; // context: facts about the repo, never replaced
    const untouched = exists && !!history[to]?.includes(kitHash(readKit(dest)));
    if (exists && !untouched && !force) {
      r.differ.push(to);
      continue;
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readKit(from));
    (!exists ? r.created : untouched ? r.updated : r.replaced).push(to);
  }
  r.ignored = ignoreStateDir(root);
  r.hooks = [...agyHooks(root), ...claudeHooks(root)];
  return r;
}

/** A settings file we are about to merge into. Unlike readJson, refuses one it can't parse instead of replacing it. */
function readSettings(path) {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path} is not valid JSON (${e.message}). Fix it, then run \`bun foundary init\`.`);
  }
}

/** Antigravity: .agents/hooks.json */
function agyHooks(root) {
  const path = join(root, ".agents", "hooks.json");
  const all = readSettings(path);
  const edits = "edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file";
  const added = [];
  for (const [group, event, matcher, script, timeout] of [
    // agy runs factory agents in "auto" mode: without this one they could run any command
    ["factory-command-rules", "PreToolUse", "run_command", "pre-command.js", 30],
    ["factory-edit-guards", "PreToolUse", edits, "pre-edit.js", 60],
    ["factory-edit-guards", "PostToolUse", edits, "post-edit.js", 60],
  ]) {
    all[group] ??= {};
    const list = (all[group][event] ??= []);
    if (JSON.stringify(list).includes(script)) continue;
    list.push({ matcher, hooks: [{ type: "command", command: `bun ../${FACTORY_DIR}/hooks/${script}`, timeout }] });
    added.push(`.agents/hooks.json: ${event} → ${script}`);
  }
  if (added.length) writeJson(path, all);
  return added;
}

/** Claude Code: .claude/settings.json */
function claudeHooks(root) {
  const path = join(root, ".claude", "settings.json");
  const settings = readSettings(path);
  settings.hooks ??= {};
  const added = [];
  for (const [event, script] of [["PreToolUse", "pre-edit.js"], ["PostToolUse", "post-edit.js"]]) {
    const list = (settings.hooks[event] ??= []);
    if (JSON.stringify(list).includes(script)) continue;
    list.push({
      matcher: "Edit|Write|MultiEdit",
      hooks: [{ type: "command", command: `bun "$CLAUDE_PROJECT_DIR/${FACTORY_DIR}/hooks/${script}"`, timeout: 60 }],
    });
    added.push(`.claude/settings.json: ${event} → ${script}`);
  }
  if (added.length) writeJson(path, settings);
  return added;
}

/**
 * Why an install in `project` should not touch it, or null when it should.
 * `project` is the folder whose package.json the install ran for.
 */
export function skipReason(project, git, env = process.env) {
  if (resolve(project) === PACKAGE_DIR) return "this is the foundary repo itself";
  if (env.FOUNDARY_SKIP_POSTINSTALL) return "FOUNDARY_SKIP_POSTINSTALL is set";
  if (env.CI) return "CI";
  if (env.FACTORY_ROLE) return "installed by a factory agent";
  const g = git(["rev-parse", "--show-prefix", "--absolute-git-dir", "--path-format=absolute", "--git-common-dir"], project);
  if (g.code !== 0) return null; // not a git repo (yet)
  const [prefix, gitDir, commonDir] = g.out.split(/\r?\n/);
  if (prefix) return "not the root of the git repository; the factory has to be installed there";
  // the loop installs dependencies in every ticket's worktree: files created there would end up in its diff
  if (resolve(gitDir) !== resolve(commonDir)) return "a git worktree";
  return null;
}

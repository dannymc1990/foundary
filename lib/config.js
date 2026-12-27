// Loads the factory's configuration, in three layers (each overrides the one before):
//   1. `defaults` below: every option has one here.
//   2. factory.config.js: the repo's commands, paths and gate rules (code, with comments).
//   3. factory.settings.json: the knobs listed in SETTINGS, edited from the dashboard's Settings page.
//      Committed; it holds only the values that differ from layers 1–2, and the loop and dashboard
//      pick changes to it up while they run (refreshSettings).
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { defaultSteps, linterConfig } from "./linters";
import { repoRoot } from "./util";

/**
 * @typedef {{ name: string; cmd: string; timeoutMs?: number }} SnapshotStep
 * @typedef {import("./pricing").Rates} Rates
 */

/**
 * @typedef {{
 *   mainBranch: string;
 *   // "biome" | "eslint" | "oxlint" | null: fills in gate.lint, standards.fileFix / fileCheck and the lint snapshot step (lib/linters.js).
 *   linter: string | null;
 *   // How many general workers run at once.
 *   workers: number;
 *   // "review": finished work waits on a branch for you. "auto": merged into main once the gate passes.
 *   mergeMode: "review" | "auto";
 *   // Push main to this remote after an auto merge (null = never push).
 *   pushRemote: string | null;
 *   // Where worker worktrees live. Outside the repo so lint/test globs never see them.
 *   worktreesDir: string;
 *   // Commands run in a fresh worktree before the worker starts.
 *   worktreeSetup: string[];
 *   pollMs: number;
 *   budget: { dailyUsd: number | null };
 *   queue: {
 *     maxOpen: number;
 *     maxNewPerSensorPerRound: number;
 *     maxAttempts: number;
 *     // Similarity (0..1) above which a new ticket counts as a duplicate.
 *     dedupeThreshold: number;
 *     // Hold new work while this many tickets need a human (review, blocked, failed). 0 = never hold.
 *     maxInterjections: number;
 *   };
 *   sensors: string[];
 *   snapshot: {
 *     auto: boolean;
 *     everyMerged: number;
 *     everyMinutes: number;
 *     keep: number;
 *     steps: SnapshotStep[];
 *     screens: null | {
 *       startCmd: string;
 *       baseUrl: string;
 *       paths: string[];
 *       readyTimeoutMs: number;
 *     };
 *   };
 *   gate: {
 *     // {files} is replaced with the changed code files. Empty string disables a check.
 *     lint: string;
 *     typecheck: string;
 *     // Max new test cases per ticket; tickets can raise it with `testBudget`.
 *     testBudget: number;
 *     // Paths workers may never change.
 *     protectedPaths: string[];
 *     // Generated files (e.g. a committed build) the gate puts back before checking a worker's change,
 *     // instead of failing it on the protected check. Usually also in protectedPaths.
 *     revert?: string[];
 *     // Added lines matching these fail the gate (suppressions, focused/skipped tests).
 *     forbiddenPatterns: string[];
 *     // Fail (true) or warn (false) when a change touches files outside the ticket's area.
 *     strictScope: boolean;
 *     retries: number;
 *     // Paths the gate ignores entirely (the factory's own code, vendored and generated files).
 *     ignore: string[];
 *   };
 *   tests: {
 *     // {files} is replaced with the test files to run.
 *     cmd: string;
 *     fullCmd: string;
 *     globs: string[];
 *     chunkSize: number;
 *     fullSuiteTriggers: string[];
 *     timeoutMs: number;
 *   };
 *   standards: { doc: string; codeExtensions: string[]; fileFix: string; fileCheck: string };
 *   atlas: { dir: string; tiers: string[] };
 *   scribe: { agent: string; cacheThreshold: number; lockTimeoutMs: number };
 *   harness: {
 *     // Fallback runner backend when nothing is assigned (FACTORY_HARNESS forces one for all).
 *     provider: "claude" | "agy" | "custom";
 *     // The harness CLIs available, by name. The provider is read from the exe's name:
 *     // claude(.exe) → Claude Code, agy/antigravity(.exe) → Antigravity, anything else → custom.
 *     harnesses: { name: string; exe: string }[];
 *     // Which harness each kind of work runs on, and its extra CLI args (model, effort…): coding, visual
 *     // and qa (see CATEGORIES), plus optional per-agent entries (see HARNESS_SLOTS; null = its category's).
 *     // QA must not run on coding's harness: loadConfig and saveSettings throw if it does.
 *     assign: Record<string, { harness: string; args: string } | null>;
 *     // Directory containing canonical agent markdown files.
 *     agentsDir: string;
 *     // Only set true inside a sandbox / container you are happy to let agents loose in.
 *     skipPermissions: boolean;
 *     timeoutMs: number;
 *     maxTurns: Record<string, number>;
 *     models: Record<string, string>;
 *     // Extra shell patterns allowed per role (translated per provider where supported).
 *     bash: Record<string, string[]>;
 *     // More rules for workers on top of bash.worker, added from the dashboard's Settings page.
 *     allowWorker: string[];
 *     // pricing: USD per million tokens by model-name prefix ("*" = any other model), for harnesses that
 *     // don't report their own cost (lib/pricing.js). inputIncludesCache: input tokens already count cache reads.
 *     providers: {
 *       claude: { pricing: Record<string, Rates> };
 *       agy: { mode: string; sandbox: boolean; pricing: Record<string, Rates>; inputIncludesCache: boolean };
 *       custom: {};
 *     };
 *   };
 *   monitor: { everyCompleted: number; windowDays: number; repeatClusterMin: number };
 *   // How thorough the sensors' checks are (lib/grading.js).
 *   checks: { strictness: "standard" | "lax" };
 *   // Markdown roadmap to import features from (`bun factory import`).
 *   roadmap: {
 *     file: string | null;
 *     // At most this many roadmap features in flight at once.
 *     keep: number;
 *     // Let the loop top up from the roadmap by itself.
 *     auto: boolean;
 *   };
 *   // The dashboard. `auto`: `bun factory run` starts it if it isn't already up.
 *   // appUrl: where the app under development runs (e.g. its dev server); the dashboard's
 *   // "Launch app" button opens it in a new tab. null hides the button.
 *   // appName: shown at the top left of the dashboard. appImage: the logo beside it, an http(s)/data URL or a
 *   // png/jpg/gif/webp path from the repo root; null shows the first letter of appName instead.
 *   ui: { auto: boolean; port: number; lan: boolean; appUrl: string | null; appName: string; appImage: string | null };
 * }} FactoryConfig
 */

export const defaults = {
  mainBranch: "main",
  linter: null,
  workers: 2,
  mergeMode: "review",
  pushRemote: null,
  worktreesDir: "../{repo}.worktrees",
  worktreeSetup: ["bun install --frozen-lockfile"],
  pollMs: 15_000,
  budget: { dailyUsd: 20 },
  queue: { maxOpen: 30, maxNewPerSensorPerRound: 4, maxAttempts: 3, dedupeThreshold: 0.55, maxInterjections: 10 },
  sensors: ["sensor-bugs", "sensor-ux", "sensor-health"],
  snapshot: {
    auto: true, // false: the loop never senses by itself; run `bun factory sense` when you want a round
    everyMerged: 3,
    everyMinutes: 120,
    keep: 10,
    steps: null, // null: tests, plus lint and typecheck when they are set (defaultSteps)
    screens: null,
  },
  gate: {
    lint: null,
    typecheck: "bunx tsc --noEmit",
    testBudget: 5,
    protectedPaths: [
      ".factory/**",
      ".agents/**",
      ".claude/**",
      "AGENTS.md",
      "CLAUDE.md",
      "node_modules/foundary/**",
      "factory.config.js",
      "factory.settings.json",
      "biome.json",
      "biome.jsonc",
      "eslint.config.*",
      ".eslintrc*",
      ".oxlintrc.json*",
      "oxlint.config.*",
      "docs/**",
      "tsconfig*.json",
      "bunfig.toml",
    ],
    forbiddenPatterns: [
      "biome-ignore",
      "eslint-disable",
      "oxlint-disable",
      "@ts-ignore",
      "@ts-nocheck",
      "\\b(it|test|describe)\\.(skip|only|todo)\\(",
    ],
    strictScope: false,
    retries: 2,
    ignore: ["node_modules/foundary/**", "**/node_modules/**", "**/dist/**", "**/*.d.ts"],
  },
  tests: {
    cmd: "bun test {files}",
    fullCmd: "bun test",
    globs: ["**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "**/*.spec.tsx", "**/*.test.js"],
    chunkSize: 25,
    fullSuiteTriggers: ["package.json", "bun.lock", "bun.lockb", "bunfig.toml", "tsconfig.json"],
    timeoutMs: 10 * 60_000,
  },
  standards: {
    doc: "docs/CODE_STANDARDS.md",
    codeExtensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
    fileFix: null,
    fileCheck: null,
  },
  atlas: { dir: ".agents/atlas", tiers: ["shared", "api", "web"] },
  scribe: { agent: "scribe", cacheThreshold: 0.6, lockTimeoutMs: 15 * 60_000 },
  harness: {
    provider: "claude",
    harnesses: [
      { name: "Claude", exe: "claude" },
      { name: "Antigravity", exe: "agy" },
    ],
    assign: {
      coding: { harness: "Claude", args: "" },
      visual: { harness: "Antigravity", args: "" },
      qa: { harness: "Antigravity", args: "" },
      ...Object.fromEntries(["foreman", "gardener", "monitor", "scribe", "sensor-bugs", "sensor-ux", "sensor-health"].map((a) => [a, null])),
    },
    agentsDir: ".agents/agents",
    skipPermissions: false,
    timeoutMs: 45 * 60_000,
    maxTurns: { worker: 80, sensor: 40, foreman: 30, monitor: 30, gardener: 60, scribe: 40 },
    models: {},
    allowWorker: [],
    bash: {
      worker: [
        "Bash(bun:*)",
        "Bash(bunx:*)",
        "Bash(git status:*)",
        "Bash(git diff:*)",
        "Bash(git log:*)",
        "Bash(git show:*)",
        "Bash(ls:*)",
        "Bash(rg:*)",
      ],
      sensor: [
        "Bash(bun factory ask:*)",
        "Bash(bun node_modules/foundary/cli.js ask:*)",
        "Bash(bun factory tests:*)",
        "Bash(bun node_modules/foundary/cli.js tests:*)",
        "Bash(bun factory shot:*)",
        "Bash(bun node_modules/foundary/cli.js shot:*)",
        "Bash(bun run atlas:*)",
        "Bash(git log:*)",
        "Bash(git diff:*)",
        "Bash(ls:*)",
      ],
      readonly: [
        "Bash(bun factory ask:*)",
        "Bash(bun node_modules/foundary/cli.js ask:*)",
        "Bash(bun run atlas:*)",
        "Bash(git log:*)",
        "Bash(git diff:*)",
        "Bash(ls:*)",
      ],
      monitor: ["Bash(bun factory:*)", "Bash(bun node_modules/foundary/cli.js:*)", "Bash(git log:*)", "Bash(ls:*)"],
      scribe: [
        "Bash(bun run atlas:*)",
        "Bash(bun:*)",
        "Bash(git diff:*)",
        "Bash(git log:*)",
        "Bash(git show:*)",
        "Bash(ls:*)",
        "Bash(rg:*)",
      ],
      discover: ["Bash(bun:*)", "Bash(bunx:*)", "Bash(git:*)", "Bash(ls:*)", "Bash(rg:*)", "Bash(wc:*)"],
    },
    providers: {
      // How the factory talks to each kind of harness CLI. Which exe runs, and its model and effort, are
      // harness.harnesses and harness.assign (factory.settings.json, Settings page), not set here.
      claude: {
        // Claude Code reports each run's cost itself; this table only prices a run that reports none
        pricing: {},
      },
      agy: {
        // "auto" runs commands without asking; node_modules/foundary/hooks/pre-command.js (in .agents/hooks.json) then
        // limits them to harness.bash / allowWorker per role. In "accept-edits" headless agy refuses every
        // command without an exact allow-rule, and ignores a hook's allow, so agents could not run tests.
        // A `--mode` in an assignment's args replaces it.
        mode: "auto",
        sandbox: false,
        // Antigravity bills a quota and reports no dollars, so its runs are priced from their tokens at the
        // Gemini API rates (December 2026, USD per million tokens). Check ai.google.dev/pricing and keep these current.
        inputIncludesCache: true,
        pricing: {
          "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.3 },
          "gemini-4-carbon": { input: 4, output: 20, cacheRead: 0.4 },
          "gemini-4-argon": { input: 4, output: 20, cacheRead: 0.4 },
          "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075 },
          "gemini-pro-orchestrator": { input: 4, output: 20, cacheRead: 0.4 },
          "*": { input: 4, output: 20, cacheRead: 0.4 },
        },
      },
      // any other exe: its args take {agent} {agentFile} {model} {cwd} {resume}; with no {agentFile}
      // the agent's instructions go on stdin ahead of the prompt
      custom: {},
    },
  },
  // everyCompleted: merges to main between monitor runs (1 = after every merge)
  monitor: { everyCompleted: 1, windowDays: 7, repeatClusterMin: 3 },
  // strictness "lax": only crashes, major visual faults, performance and security problems file tickets
  // or fail a merged ticket's verification (lib/grading.js). "standard": the sensors' own judgement.
  checks: { strictness: "standard" },
  roadmap: { file: null, keep: 3, auto: false },
  ui: { auto: true, port: 4400, lan: false, appUrl: null, appName: "factory", appImage: null },
};

function isObj(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function merge(base, over) {
  if (!isObj(over)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : v;
  return out;
}

/**
 * Migrate any legacy `claude: { ... }` config block into `harness` so older
 * `factory.config.js` or `factory.settings.json` files continue working seamlessly.
 */
export function normalizeHarness(raw) {
  if (!isObj(raw)) return raw;
  const legacy = raw.claude;
  if (!isObj(legacy)) return raw;
  const h = isObj(raw.harness) ? structuredClone(raw.harness) : {};
  h.providers = isObj(h.providers) ? h.providers : {};
  h.providers.claude = isObj(h.providers.claude) ? h.providers.claude : {};

  if (legacy.bin !== undefined && h.providers.claude.bin === undefined) h.providers.claude.bin = legacy.bin;
  if (legacy.skipPermissions !== undefined && h.skipPermissions === undefined) h.skipPermissions = legacy.skipPermissions;
  if (legacy.timeoutMs !== undefined && h.timeoutMs === undefined) h.timeoutMs = legacy.timeoutMs;
  if (isObj(legacy.maxTurns)) h.maxTurns = merge(legacy.maxTurns, h.maxTurns ?? {});
  if (isObj(legacy.models)) h.providers.claude.models = merge(legacy.models, h.providers.claude.models ?? {});
  if (isObj(legacy.bash)) h.bash = merge(legacy.bash, h.bash ?? {});
  if (Array.isArray(legacy.allowWorker) && h.allowWorker === undefined) h.allowWorker = legacy.allowWorker;

  const out = { ...raw, harness: h };
  delete out.claude;
  return out;
}

// ---------------------------------------------------------------- categories (which harness does what)

/**
 * The three kinds of work, each on its own harness:
 *   coding: code and planning (worker, gardener, foreman, monitor, scribe, setup, discover)
 *   visual: UI, artwork, sound and graphics (a worker on a ux ticket, or one marked category "visual")
 *   qa:     reviewing everything, code and visual (the sensors, which file and verify tickets)
 */
export const CATEGORIES = ["coding", "visual", "qa"];

/** The category an agent run belongs to. `ticket` is the ticket it works on, when there is one. */
export function categoryFor(agent, ticket = null) {
  if (agent.startsWith("sensor")) return "qa";
  if ((agent === "worker" || agent === "gardener") && ticket) {
    if (ticket.category === "visual" || ticket.category === "coding") return ticket.category;
    if (ticket.kind === "ux") return "visual";
  }
  return "coding";
}

/** The agent that works a ticket: the scribe for docs, the gardener for garden, otherwise a worker. */
export function ticketAgent(ticket) {
  return ticket.kind === "docs" ? "scribe" : ticket.kind === "garden" ? "gardener" : "worker";
}

/** The harness category a ticket's work runs on (coding / visual / qa), shown wherever the ticket is listed. */
export function ticketHarness(ticket) {
  return categoryFor(ticketAgent(ticket), ticket);
}

const unquote = (p) => String(p).trim().replace(/^["']|["']$/g, "");

/** The provider an exe runs, from its file name: claude → "claude", agy / antigravity → "agy", else "custom". */
export function providerFromBin(bin) {
  const name = basename(unquote(bin).replace(/\\/g, "/"))
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1|sh)$/, "");
  if (name === "claude") return "claude";
  if (name === "agy" || name.startsWith("antigravity")) return "agy";
  return "custom";
}

function sameExe(a, b) {
  const norm = (p) => {
    const s = unquote(p);
    const abs = /[\\/]/.test(s) ? resolve(s) : s;
    return process.platform === "win32" ? abs.toLowerCase() : abs;
  };
  return norm(a) === norm(b);
}

/**
 * The places a harness is assigned (harness.assign): the three categories, then agents that may run on a
 * harness of their own. An agent left unassigned (null) runs on its `parent` category's.
 */
export const HARNESS_SLOTS = [
  { key: "coding", label: "Coding & logic", who: "workers on code tickets" },
  { key: "visual", label: "Visual", who: "workers on UI, artwork, sound and graphics tickets" },
  { key: "qa", label: "QA", who: "the sensors; must differ from coding & logic" },
  { key: "foreman", parent: "coding", label: "Foreman", who: "splits features into tickets" },
  { key: "gardener", parent: "coding", label: "Gardener", who: "prunes the test suite" },
  { key: "monitor", parent: "coding", label: "Monitor", who: "tunes the ticket context from the factory report" },
  { key: "scribe", parent: "coding", label: "Scribe", who: "answers questions, writes docs and comments" },
  { key: "sensor-bugs", parent: "qa", label: "Bug sensor", who: "files defects from tests, lint and console output" },
  { key: "sensor-ux", parent: "qa", label: "UX sensor", who: "judges screenshots and copy" },
  { key: "sensor-health", parent: "qa", label: "Health sensor", who: "tracks codebase health trends" },
];

/** CLI args typed as one string → argv, honouring "double" and 'single' quotes. */
export function splitArgs(s) {
  return (String(s ?? "").match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((a) => a.replace(/^(["'])(.*)\1$/, "$2"));
}

/** The value of `--flag value` or `--flag=value` in argv, else undefined. */
export function flagValue(args, flag) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) return args[i + 1];
    if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
  }
  return undefined;
}

export const hasFlag = (args, flag) => args.some((a) => a === flag || a.startsWith(`${flag}=`));

const findHarness = (h, name) => (h?.harnesses ?? []).find((x) => x.name.toLowerCase() === String(name ?? "").toLowerCase());

/** The assignment a run uses: the agent's own, else its category's. */
export function assignmentFor(h, category, agent = null) {
  return (agent && h?.assign?.[agent]) || h?.assign?.[category] || null;
}

/**
 * Throws when the harness setup can't run: a harness without a name or exe, a name used twice, a category
 * with nothing assigned, an assignment naming a harness that isn't listed, or QA work (the qa category or a
 * sensor) on the same harness as coding — QA reviews coding's work, so it needs a different harness and model.
 */
export function checkHarness(h) {
  const list = h?.harnesses ?? [];
  const seen = new Set();
  for (const x of list) {
    if (!x?.name?.trim() || !x?.exe?.trim()) throw new Error("factory: every harness in harness.harnesses needs a name and an exe");
    const k = x.name.toLowerCase();
    if (seen.has(k)) throw new Error(`factory: two harnesses are called ${x.name}`);
    seen.add(k);
  }
  for (const s of HARNESS_SLOTS) {
    const a = h?.assign?.[s.key];
    if (!a) {
      if (!s.parent) throw new Error(`factory: harness.assign.${s.key} must name a harness for ${s.label} work`);
      continue;
    }
    if (!findHarness(h, a.harness)) throw new Error(`factory: harness.assign.${s.key} names ${a.harness}, which is not in harness.harnesses`);
  }
  const coding = findHarness(h, h.assign.coding.harness);
  for (const s of HARNESS_SLOTS.filter((x) => x.key === "qa" || x.parent === "qa")) {
    const a = h.assign[s.key];
    if (!a) continue;
    const qa = findHarness(h, a.harness);
    if (sameExe(qa.exe, coding.exe) || providerFromBin(qa.exe) === providerFromBin(coding.exe)) {
      throw new Error(
        `factory: ${s.label} (${qa.name}) cannot run on the same harness as coding & logic (${coding.name}). ` +
          "QA reviews coding's work, so it must run on a different harness and model.",
      );
    }
  }
}

/**
 * The harness for one run: provider name, harness options, provider block, the exe to spawn, the harness's
 * name and the assignment's extra CLI args. The agent's own assignment wins over its category's.
 * FACTORY_HARNESS forces one provider (the first harness of that kind, else its bare name) for everything.
 */
export function resolveHarness(cfg, category = "coding", agent = null) {
  const h = cfg.harness ?? defaults.harness;
  const providers = h.providers ?? defaults.harness.providers;
  const forced = process.env.FACTORY_HARNESS;
  const a = forced ? null : assignmentFor(h, category, agent);
  const entry = a ? findHarness(h, a.harness) : forced ? (h.harnesses ?? []).find((x) => providerFromBin(x.exe) === forced) : null;
  const provider = entry ? providerFromBin(entry.exe) : forced || h.provider || "claude";
  const bin = entry ? unquote(entry.exe) : provider;
  const block = providers[provider] ?? {};
  const providerConfig = provider === "custom" ? { ...block, command: bin } : { ...block, bin };
  return { provider, category, harness: h, providerConfig, bin, name: entry?.name ?? provider, args: splitArgs(a?.args) };
}

/** Keep a backwards-compatible `cfg.claude` view mirrored from `cfg.harness`. */
function attachLegacyView(cfg) {
  const h = cfg.harness;
  const c = h.providers?.claude ?? defaults.harness.providers.claude;
  cfg.claude = {
    bin: c.bin,
    skipPermissions: h.skipPermissions,
    timeoutMs: h.timeoutMs,
    maxTurns: h.maxTurns,
    models: { ...(h.models ?? {}), ...(c.models ?? {}) },
    allowWorker: h.allowWorker,
    bash: h.bash,
  };
  return cfg;
}

// ---------------------------------------------------------------- settings (factory.settings.json)

export const SETTINGS_FILE = "factory.settings.json";

/**
 * The options the Settings page edits. `key` is the dotted path into the config.
 * type: int | number | bool | enum | string | list | harnesses | assign. `nullable`: an empty field means
 * null (no limit / none / same as), and `empty` is what the field shows then. `when`: the setting only
 * matters while another setting has this value; the page dims it otherwise and shows `why`.
 * harnesses: the list of { name, exe }. assign: { harness, args } naming one of them.
 */
export const SETTINGS = [
  {
    key: "harness.harnesses",
    group: "Harnesses",
    type: "harnesses",
    label: "Harnesses",
    help: "",
  },
  ...HARNESS_SLOTS.map((s) => ({
    key: `harness.assign.${s.key}`,
    group: "Harness assignments",
    type: "assign",
    nullable: !!s.parent,
    empty: s.parent ? `Same as ${HARNESS_SLOTS.find((p) => p.key === s.parent).label}` : undefined,
    label: s.parent ? s.label : `${s.label} work`,
    help: `${s.who[0].toUpperCase()}${s.who.slice(1)}`,
  })),
  { key: "workers", group: "Pace", type: "int", min: 1, max: 8, label: "Workers", help: "General workers running at once." },
  {
    key: "queue.maxInterjections",
    group: "Pace",
    type: "int",
    min: 0,
    max: 200,
    label: "Hold when this many need you",
    help: "The loop starts no new work while this many tickets wait for you (review, blocked or failed), and carries on by itself once you clear some. 0 never holds.",
  },
  { key: "budget.dailyUsd", group: "Pace", type: "number", min: 0, nullable: true, empty: "No limit", label: "Daily budget (USD)", help: "Hard stop for the day once agent runs cost this much. Empty: no limit." },
  { key: "pollMs", group: "Pace", type: "int", min: 1000, max: 600_000, label: "Poll interval (ms)", help: "How often the loop looks for work." },
  {
    key: "mergeMode",
    group: "Merging",
    type: "enum",
    options: ["review", "auto"],
    label: "Merge mode",
    help: "review: finished work waits on a branch for you. auto: merged into main once it passes the gate.",
  },
  { key: "pushRemote", group: "Merging", type: "string", nullable: true, empty: "Never push", when: { key: "mergeMode", is: "auto", why: "Only used in auto mode." }, label: "Push remote", help: "Push main to this remote after each auto merge. Empty: never push." },
  { key: "queue.maxAttempts", group: "Queue", type: "int", min: 1, max: 10, label: "Attempts per ticket", help: "A ticket fails after this many attempts." },
  { key: "queue.maxOpen", group: "Queue", type: "int", min: 1, max: 500, label: "Max open tickets", help: "Sensors stop filing new tickets past this." },
  { key: "queue.maxNewPerSensorPerRound", group: "Queue", type: "int", min: 0, max: 50, label: "New tickets per sensor per round", help: "" },
  { key: "gate.testBudget", group: "Gate", type: "int", min: 0, max: 100, label: "Test budget", help: "Max new test cases per ticket (a ticket can raise its own)." },
  { key: "gate.retries", group: "Gate", type: "int", min: 0, max: 10, label: "Gate retries", help: "Times a worker may fix its own gate failures before the attempt counts as failed." },
  { key: "gate.strictScope", group: "Gate", type: "bool", label: "Strict scope", help: "Fail the gate (instead of warning) when a change touches files outside the ticket's area." },
  {
    key: "checks.strictness",
    group: "Sensing",
    type: "enum",
    options: ["standard", "lax"],
    label: "Check thoroughness",
    help: "standard: sensors file any real issue they find. lax: only a crash, a major visual fault, a performance problem or a security issue files a ticket or fails a merged ticket; nitpicks are ignored.",
  },
  { key: "snapshot.auto", group: "Sensing", type: "bool", label: "Sense automatically", help: "Off: sensors only run when you start a round (bun factory sense). Merged tickets wait in verify until then." },
  { key: "snapshot.everyMerged", group: "Sensing", type: "int", min: 1, max: 100, when: { key: "snapshot.auto", is: true, why: "Sensing is manual, so this isn't used." }, label: "Snapshot after merges", help: "Re-sense after this many merges…" },
  { key: "snapshot.everyMinutes", group: "Sensing", type: "int", min: 1, max: 10_080, when: { key: "snapshot.auto", is: true, why: "Sensing is manual, so this isn't used." }, label: "Snapshot every (minutes)", help: "…or after this long." },
  { key: "monitor.everyCompleted", group: "Sensing", type: "int", min: 1, max: 100, label: "Monitor after merges", help: "Merges between monitor runs (1 = after every merge)." },
  { key: "roadmap.auto", group: "Roadmap", type: "bool", label: "Import from the roadmap automatically", help: "" },
  {
    key: "harness.allowWorker",
    group: "Permissions",
    type: "list",
    label: "Extra commands workers may run",
    placeholder: "git rebase",
    help: "Added to every worker's allowed commands/tools from its next run. A plain command such as git rebase becomes Bash(git rebase:*); a full rule such as Bash(npm run build) or WebFetch is kept as written.",
  },
  { key: "roadmap.keep", group: "Roadmap", type: "int", min: 0, max: 20, label: "Roadmap features in flight", help: "" },
];

const getPath = (o, key) => key.split(".").reduce((v, k) => (isObj(v) ? v[k] : undefined), o);
function setPath(o, key, value) {
  const ks = key.split(".");
  let at = o;
  for (const k of ks.slice(0, -1)) at = isObj(at[k]) ? at[k] : (at[k] = {});
  at[ks.at(-1)] = value;
}
function deletePath(o, key) {
  const ks = key.split(".");
  const chain = [o];
  for (const k of ks.slice(0, -1)) {
    const next = chain.at(-1)[k];
    if (!isObj(next)) return;
    chain.push(next);
  }
  delete chain.at(-1)[ks.at(-1)];
  for (let i = chain.length - 1; i > 0; i--) if (!Object.keys(chain[i]).length) delete chain[i - 1][ks[i - 1]];
}

/** A setting's value, checked and converted. Throws with a human message when it is not acceptable. */
export function coerceSetting(spec, raw) {
  const v = typeof raw === "string" ? raw.trim() : raw;
  if (spec.nullable && (v === null || v === "" || (spec.type === "assign" && isObj(v) && !String(v.harness ?? "").trim()))) return null;
  switch (spec.type) {
    case "harnesses": {
      if (!Array.isArray(v)) throw new Error(`${spec.label}: a list`);
      const out = [];
      for (const x of v) {
        const name = String(x?.name ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
        const exe = unquote(x?.exe ?? "").slice(0, 1000);
        if (!name || !exe) throw new Error(`${spec.label}: each needs a name and an exe`);
        if (out.some((o) => o.name.toLowerCase() === name.toLowerCase())) throw new Error(`${spec.label}: ${name} is listed twice`);
        out.push({ name, exe });
      }
      if (!out.length) throw new Error(`${spec.label}: add at least one`);
      return out;
    }
    case "assign": {
      if (!isObj(v)) throw new Error(`${spec.label}: pick a harness`);
      const harness = String(v.harness ?? "").trim();
      if (!harness) throw new Error(`${spec.label}: pick a harness`);
      const args = String(v.args ?? "").trim().replace(/\s+/g, " ");
      if (args.length > 500) throw new Error(`${spec.label}: args at most 500 characters`);
      return { harness, args };
    }
    case "int":
    case "number": {
      const n = Number(v);
      if (v === "" || v === null || typeof v === "boolean" || !Number.isFinite(n)) throw new Error(`${spec.label}: enter a number`);
      if (spec.type === "int" && !Number.isInteger(n)) throw new Error(`${spec.label}: enter a whole number`);
      if (spec.min !== undefined && n < spec.min) throw new Error(`${spec.label}: at least ${spec.min}`);
      if (spec.max !== undefined && n > spec.max) throw new Error(`${spec.label}: at most ${spec.max}`);
      return n;
    }
    case "bool":
      if (typeof v !== "boolean") throw new Error(`${spec.label}: true or false`);
      return v;
    case "enum":
      if (!spec.options.includes(v)) throw new Error(`${spec.label}: one of ${spec.options.join(", ")}`);
      return v;
    case "string": {
      // an exe path copied with Explorer's "Copy as path" comes wrapped in quotes
      const str = spec.exe && typeof v === "string" ? unquote(v) : v;
      if (typeof str !== "string" || !str) throw new Error(`${spec.label}: enter a value`);
      return str.slice(0, spec.exe ? 1000 : 200);
    }
    case "list": {
      if (!Array.isArray(v)) throw new Error(`${spec.label}: a list`);
      const out = [];
      for (const item of v) {
        const rule = toolRule(item);
        if (!rule) throw new Error(`${spec.label}: "${String(item).slice(0, 60)}" is not a command or a tool rule`);
        if (!out.includes(rule)) out.push(rule);
      }
      if (out.length > 100) throw new Error(`${spec.label}: at most 100 entries`);
      return out;
    }
    default:
      throw new Error(`${spec.label}: unknown setting type`);
  }
}

/**
 * A permission rule: `git rebase` → `Bash(git rebase:*)`; something already shaped like a rule
 * (`Bash(...)`, `WebFetch`, `mcp__x__y`) is kept. Empty or malformed input → "".
 */
export function toolRule(raw) {
  const s = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (!s || s.length > 200) return "";
  if (/^[A-Z][A-Za-z]*(\(.+\))?$/.test(s) || /^mcp__\w+$/.test(s)) return s;
  const cmd = s.replace(/:?\*$/, "").trim();
  if (!cmd || /[()]/.test(cmd)) return "";
  return `Bash(${cmd}:*)`;
}

const settingsPath = () => join(repoRoot(), SETTINGS_FILE);
const mtimeOf = (p) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};

/** The settings file as written. Keys it doesn't know are kept; listed ones that don't validate are left out. */
function readSettingsFile() {
  const p = settingsPath();
  if (!existsSync(p)) return { raw: {}, valid: {} };
  let raw;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    console.error(`factory: ${SETTINGS_FILE} is not valid JSON, ignoring it (${e.message})`);
    return { raw: {}, valid: {} };
  }
  if (!isObj(raw)) return { raw: {}, valid: {} };
  const normalized = normalizeHarness(raw);
  const valid = structuredClone(normalized);
  for (const spec of SETTINGS) {
    const v = getPath(normalized, spec.key);
    if (v === undefined) continue;
    try {
      setPath(valid, spec.key, coerceSetting(spec, v));
    } catch (e) {
      console.error(`factory: ${SETTINGS_FILE}: ${e.message}; using the default`);
      deletePath(valid, spec.key);
    }
  }
  return { raw: normalized, valid };
}

/** defaults, the chosen linter's commands, then the repo's own config. */
export function baseConfig(user) {
  const cfg = merge(merge(defaults, linterConfig(user.linter)), { ...user, linter: linterConfig(user.linter).linter });
  if (!cfg.snapshot.steps) cfg.snapshot = { ...cfg.snapshot, steps: defaultSteps(cfg) };
  return cfg;
}

let cached = null;
let base = null; // defaults + factory.config.js: what a setting falls back to
let settingsStamp = 0;

export async function loadConfig() {
  if (cached) return cached;
  const file = join(repoRoot(), "factory.config.js");
  let user = {};
  if (existsSync(file)) user = normalizeHarness((await import(file)).default ?? {});
  base = baseConfig(user);
  settingsStamp = mtimeOf(settingsPath());
  const next = attachLegacyView(merge(base, readSettingsFile().valid));
  checkHarness(next.harness);
  cached = next;
  return cached;
}

/** Re-read factory.settings.json if it changed, updating `cfg` in place. Returns true when it did. */
export function refreshSettings(cfg) {
  if (!base) return false;
  const stamp = mtimeOf(settingsPath());
  if (stamp === settingsStamp) return false;
  settingsStamp = stamp;
  const next = attachLegacyView(merge(base, readSettingsFile().valid));
  try {
    checkHarness(next.harness);
  } catch (e) {
    // a running loop keeps its harnesses rather than dying mid-ticket; the next start throws
    console.error(`${e.message} Keeping the previous settings.`);
    return false;
  }
  for (const k of Object.keys(next)) cfg[k] = next[k];
  return true;
}

/** Every setting with its current value and the value it falls back to, for the Settings page. */
/** A description shown once under a group's title, for groups whose settings are laid out as rows. */
export const SETTING_GROUP_HELP = {
  Harnesses: "The agent CLIs the factory can run. Give each a name and its exe: a full path, or a command on PATH. The assignments below pick from these by name.",
  "Harness assignments":
    "Which harness each kind of work runs on, and the CLI args it gets, passed as typed. Model and effort flags here replace the factory's own. An agent left on “Same as” runs on its category's harness.",
};

export function settingsView(cfg) {
  const { raw } = readSettingsFile();
  return {
    file: SETTINGS_FILE,
    groupHelp: SETTING_GROUP_HELP,
    fields: SETTINGS.map((s) => ({
      ...s,
      value: getPath(cfg, s.key) ?? null,
      fallback: getPath(base, s.key) ?? null,
      set: getPath(raw, s.key) !== undefined,
    })),
  };
}

/**
 * Save settings (`{ "queue.maxInterjections": 10, … }`; `{ reset: true }` drops one back to its fallback).
 * The file keeps only values that differ from the fallback, so a changed default in code still applies.
 */
export function saveSettings(cfg, values) {
  const { raw } = readSettingsFile();
  const out = structuredClone(raw);
  for (const [key, v] of Object.entries(values ?? {})) {
    const spec = SETTINGS.find((s) => s.key === key);
    if (!spec) throw new Error(`unknown setting ${key}`);
    const value = isObj(v) && v.reset ? undefined : coerceSetting(spec, v);
    if (value === undefined || JSON.stringify(value) === JSON.stringify(getPath(base, key) ?? null)) deletePath(out, key);
    else setPath(out, key, value);
  }
  checkHarness(merge(base, out).harness);
  writeFileSync(settingsPath(), `${JSON.stringify(out, null, 2)}\n`);
  settingsStamp = -1; // a write within the same mtime tick still counts as a change
  refreshSettings(cfg);
  return settingsView(cfg);
}

export function worktreesDir(cfg) {
  const root = repoRoot();
  const name = root.split(/[\\/]/).pop() ?? "repo";
  return join(root, cfg.worktreesDir.replace("{repo}", name));
}

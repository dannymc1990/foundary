// Every property of foundary.config.js, in one typed list. `bun foundary init` asks about them, the file it writes
// takes its comments from here, and index.d.ts (editor types) is generated from it: `bun run types`.
import { CATEGORIES, checkHarness, coerceSetting, defaults, HARNESS_SLOTS, providerFromBin, SETTINGS } from "./config";
import { LINTERS } from "./linters";

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
export const getPath = (o, key) => pathOf(key).reduce((v, k) => (isObj(v) ? v[k] : undefined), o);
export function setPath(o, key, value) {
  const ks = pathOf(key);
  let at = o;
  for (const k of ks.slice(0, -1)) at = isObj(at[k]) ? at[k] : (at[k] = {});
  at[ks.at(-1)] = value;
}
const pathOf = (key) => key.split(".");

/** A JSON value's shape: { field: "string" | "number" | "strings" }, "?" after a field makes it optional. */
function shapeError(v, shape, what) {
  if (!isObj(v)) return `${what} must be an object like { ${Object.keys(shape).join(", ")} }`;
  for (const k of Object.keys(v)) if (!(k in shape) && !(`${k}?` in shape)) return `${what} has no field "${k}"`;
  for (const [k, type] of Object.entries(shape)) {
    const name = k.replace("?", "");
    if (v[name] === undefined && k.endsWith("?")) continue;
    const ok = type === "strings" ? Array.isArray(v[name]) && v[name].every((x) => typeof x === "string") : typeof v[name] === type;
    if (!ok) return `${what}: ${name} must be ${type === "strings" ? "a list of strings" : `a ${type}`}`;
  }
  return null;
}
const RATES = { input: "number", output: "number", "cacheRead?": "number", "cacheWrite?": "number" };
const STEP = { name: "string", cmd: "string", "timeoutMs?": "number" };
const SCREENS = { startCmd: "string", baseUrl: "string", paths: "strings", readyTimeoutMs: "number" };
const tsShape = (s) => `{ ${Object.entries(s).map(([k, t]) => `${k}: ${t === "strings" ? "string[]" : t}`).join("; ")} }`;
const rates = {
  type: "json",
  ts: `Record<string, ${tsShape(RATES)}>`,
  check: (v) => (isObj(v) ? Object.entries(v).map(([k, r]) => shapeError(r, RATES, k)).find(Boolean) : "must be an object of model names"),
};
const seconds = { type: "int", min: 1000 };
const count = { type: "int", min: 1 };
const share = { type: "number", min: 0, max: 1 };

/** The Settings page's own specs, by key: same type, limits and help here. */
const setting = (key, more) => {
  const s = SETTINGS.find((x) => x.key === key);
  return { ...s, type: s.type === "list" ? "rules" : s.type, help: s.help.replace(/ Empty: [^.]*\.$/, "") || `${s.label}.`, ...more };
};
const p = (key, type, help, more = {}) => ({ key, ...(typeof type === "string" ? { type } : type), help, ...more });

/**
 * type: string | int | number | bool | enum | strings (a list) | rules (tool rules) | harnesses | assign | json.
 * nullable: null is allowed, `none` says what it means. off: "" is allowed and turns the check off.
 */
export const PROPERTIES = [
  p("ui.appName", "string", "Name of the app, shown at the top left of the dashboard."),
  p("mainBranch", "string", "The branch finished work is merged into.", { pattern: /^[^\s~^:?*[\\]+$/, patternHelp: "a branch name" }),
  p("linter", "enum", "Runs in the gate, after each edit and in snapshots. `bun foundary init --linter` changes and installs it.", {
    options: [...Object.keys(LINTERS), "none"],
    hints: { ...Object.fromEntries(Object.entries(LINTERS).map(([k, l]) => [k, l.hint])), none: "no lint checks" },
  }),
  setting("workers"),
  setting("mergeMode"),
  setting("pushRemote", { none: "never push" }),
  p("worktreesDir", "string", "Where the workers' checkouts live. {repo} is this folder's name. Keep it outside the repo so lint and test globs never see it."),
  p("worktreeSetup", "strings", "Commands run in a fresh checkout before a worker starts."),
  setting("pollMs", { help: "How often the loop looks for work, in ms." }),
  setting("budget.dailyUsd", { none: "no limit" }),
  setting("queue.maxOpen"),
  setting("queue.maxNewPerSensorPerRound"),
  setting("queue.maxAttempts"),
  p("queue.dedupeThreshold", share, "How alike (0 to 1) a new ticket must be to an open one to count as a duplicate."),
  setting("queue.maxInterjections"),
  p("sensors", "strings", "The agents that look at each snapshot and file tickets."),
  setting("snapshot.auto"),
  setting("snapshot.everyMerged", { help: "Take a snapshot after this many merges…" }),
  setting("snapshot.everyMinutes", { help: "…or after this many minutes, if there are new commits or merged tickets to verify." }),
  p("snapshot.keep", count, "Snapshots to keep; older ones are deleted."),
  p("snapshot.steps", "json", 'What a snapshot runs: [{ "name": "tests", "cmd": "bun test" }].', {
    nullable: true,
    none: "tests, plus lint and typecheck when those are on",
    ts: `${tsShape(STEP)}[]`,
    check: (v) => (Array.isArray(v) ? v.map((s, i) => shapeError(s, STEP, `step ${i + 1}`)).find(Boolean) : "must be a list of steps"),
  }),
  p("snapshot.screens", "json", 'Screenshots for the UX sensor (needs Playwright): { "startCmd": "bun run dev", "baseUrl": "http://localhost:3000", "paths": ["/"], "readyTimeoutMs": 60000 }.', {
    nullable: true,
    none: "no screenshots",
    ts: tsShape(SCREENS),
    check: (v) => shapeError(v, SCREENS, "screens"),
  }),
  p("gate.lint", "string", "Lint command for changed files; {files} is replaced with them.", { nullable: true, none: "the linter's own command", off: true }),
  p("gate.typecheck", "string", "Typecheck command.", { nullable: true, none: "no typecheck" }),
  setting("gate.testBudget"),
  p("gate.protectedPaths", "strings", "Paths (globs) workers may never change."),
  p("gate.revert", "strings", "Generated files (globs) the gate puts back instead of failing on, such as a committed build."),
  p("gate.forbiddenPatterns", "strings", "Added lines matching these regular expressions fail the gate.", { regex: true }),
  setting("gate.strictScope"),
  setting("gate.retries"),
  p("gate.ignore", "strings", "Paths (globs) the gate ignores entirely."),
  p("tests.cmd", "string", "Test command for the affected tests; {files} is replaced with them."),
  p("tests.fullCmd", "string", "Command for the whole test suite."),
  p("tests.globs", "strings", "What counts as a test file."),
  p("tests.chunkSize", count, "Test files per process. Lower it if the suite uses a lot of memory."),
  p("tests.fullSuiteTriggers", "strings", "Files whose change runs the whole suite."),
  p("tests.timeoutMs", seconds, "Time limit for a test run, in ms."),
  p("standards.doc", "string", "Your code standards, named in every ticket."),
  p("standards.codeExtensions", "strings", "File types that count as code."),
  p("standards.fileFix", "string", "Command that fixes a file after an agent edits it; {file} is replaced with it.", { nullable: true, none: "the linter's own command", off: true }),
  p("standards.fileCheck", "string", "Command that checks a file after an agent edits it; {file} is replaced with it.", { nullable: true, none: "the linter's own command", off: true }),
  p("atlas.dir", "string", "Where the scribe keeps its notes on how the code works."),
  p("atlas.tiers", "strings", "The atlas's folders: one per part of the codebase."),
  p("scribe.agent", "string", "The agent that answers questions about the codebase."),
  p("scribe.cacheThreshold", share, "How alike (0 to 1) a question must be to an earlier one to reuse its answer."),
  p("scribe.lockTimeoutMs", seconds, "How long a question waits for the scribe to be free, in ms."),
  p("harness.provider", "enum", "Kind of agent CLI used when nothing is assigned.", { options: ["claude", "agy", "custom"] }),
  setting("harness.harnesses", { help: "The agent CLIs you have, as name=exe: a command on PATH or a full path. QA must run on another kind than coding." }),
  ...HARNESS_SLOTS.map((s) =>
    setting(`harness.assign.${s.key}`, {
      help: `${s.label} (${s.who}): a harness name, then any CLI args, such as \`Claude --model sonnet\`.`,
      none: s.parent && `same as ${s.parent}`,
    }),
  ),
  p("harness.agentsDir", "string", "Where the agents' instructions are."),
  p("harness.skipPermissions", "bool", "Let agents run anything without asking. Only inside a container or VM."),
  p("harness.timeoutMs", seconds, "Time limit for one agent run, in ms."),
  ...Object.keys(defaults.harness.maxTurns).map((role) => p(`harness.maxTurns.${role}`, count, `Most turns a ${role} run may take.`)),
  p("harness.models", "json", 'Model per agent, when its assignment names none: { "worker": "sonnet" }.', {
    ts: "Record<string, string>",
    check: (v) => (isObj(v) && Object.values(v).every((x) => typeof x === "string") ? null : "must be an object of agent names and models"),
  }),
  setting("harness.allowWorker"),
  ...Object.keys(defaults.harness.bash).map((role) => p(`harness.bash.${role}`, "rules", `Commands a ${role} agent may run.`)),
  p("harness.providers.claude.pricing", rates, "Claude Code: USD per million tokens by model, only for runs that report no cost."),
  setting("harness.providers.claude.cacheTtl"),
  setting("harness.providers.claude.userSetup"),
  p("harness.providers.agy.mode", "string", "Antigravity's --mode. In auto, the factory's hook limits commands to the lists above."),
  p("harness.providers.agy.sandbox", "bool", "Run Antigravity in its sandbox."),
  p("harness.providers.agy.inputIncludesCache", "bool", "Antigravity's input tokens already count cache reads."),
  p("harness.providers.agy.pricing", rates, "Antigravity: USD per million tokens by model-name prefix; * is any other. Check ai.google.dev/pricing."),
  setting("monitor.everyCompleted"),
  p("monitor.windowDays", count, "Days of history the factory report covers."),
  p("monitor.repeatClusterMin", count, "Times a question must be asked before the report lists it as repeated."),
  setting("checks.strictness"),
  p("roadmap.file", "string", "Markdown roadmap that `bun foundary import` adds features from.", { nullable: true, none: "no roadmap" }),
  setting("roadmap.keep"),
  setting("roadmap.auto"),
  p("ui.auto", "bool", "`bun foundary run` also opens the dashboard."),
  p("ui.port", "int", "The dashboard's port; the next free one is used if it is taken.", { min: 1, max: 65_535 }),
  p("ui.lan", "bool", "Also serve the dashboard to your network, for a phone."),
  p("ui.appUrl", "string", 'Where your app runs, for the dashboard\'s "Launch app" button, which works while the app is running.', { nullable: true, none: "no button" }),
  p("ui.appImage", "string", "Logo beside the name: a URL, or an image path from the repo root.", { nullable: true, none: "the name's first letter" }),
  p("shots.html", "string", "The built page `bun foundary shot` takes screenshots of."),
  p("shots.path", "string", "Page path to open, with any URL parameters.", { nullable: true, none: "the page above" }),
  p("shots.ready", "string", "JavaScript that is true once the app has drawn.", { nullable: true, none: "don't wait for anything" }),
  p("shots.readyTimeoutMs", seconds, "How long to wait for that, in ms."),
  p("shots.settleMs", "int", "Extra wait before the first step, in ms.", { min: 0 }),
  p("shots.prelude", "string", "Steps run before every screenshot, such as `click,wait:500` to close a dialog.", { nullable: true, none: "no steps" }),
  p("shots.width", count, "Screenshot width."),
  p("shots.height", count, "Screenshot height."),
  p("shots.fakePointerLock", "bool", "Pretend the page got pointer lock, which headless browsers never grant."),
];

// ---------------------------------------------------------------- text <-> value

/** Split on commas that are not inside brackets or quotes: globs like *.{ts,tsx} stay whole. */
function splitList(s) {
  const out = [""];
  let depth = 0;
  for (const c of s) {
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth = Math.max(0, depth - 1);
    if (c === "," && !depth) out.push("");
    else out[out.length - 1] += c;
  }
  return out.map((x) => x.trim()).filter(Boolean);
}

/** A value as one line of text that parseValue reads back to the same value. */
export function formatValue(spec, v) {
  if (v === null) return "none";
  if (v === "" && spec.off) return "off";
  if (spec.type === "assign") return `${v.harness} ${v.args}`.trim();
  if (spec.type === "harnesses") return v.map((h) => `${h.name}=${h.exe}`).join(", ");
  if (spec.type === "strings" || spec.type === "rules") {
    const s = v.join(", ");
    return v.length && !s.startsWith("[") && JSON.stringify(splitList(s)) === JSON.stringify(v) ? s : JSON.stringify(v);
  }
  return typeof v === "string" ? v : JSON.stringify(v);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`not valid JSON: ${e.message.replace(/^JSON Parse error: /, "")}`);
  }
}

/**
 * Typed text as a value of the property's type. Throws with a message for the person typing.
 * `values`: the answers so far, for properties that depend on others.
 */
export function parseValue(spec, input, values = defaults) {
  const text = String(input).trim();
  const lower = text.toLowerCase();
  if (spec.nullable && (lower === "none" || lower === "null")) return null;
  if (spec.off && lower === "off") return "";
  const label = { ...spec, label: spec.key };
  switch (spec.type) {
    case "bool": {
      if (["true", "yes", "y", "on"].includes(lower)) return true;
      if (["false", "no", "n", "off"].includes(lower)) return false;
      throw new Error("true or false");
    }
    case "string": {
      if (!text) throw new Error("enter a value");
      if (spec.pattern && !spec.pattern.test(text)) throw new Error(`enter ${spec.patternHelp}`);
      return text;
    }
    case "strings":
    case "rules": {
      const list = lower === "none" ? [] : text.startsWith("[") ? parseJson(text) : splitList(text);
      if (!Array.isArray(list) || list.some((x) => typeof x !== "string" || !x)) throw new Error("a list of texts, separated by commas");
      if (spec.regex)
        for (const x of list) {
          try {
            new RegExp(x);
          } catch (e) {
            throw new Error(e.message);
          }
        }
      return spec.type === "rules" ? coerceSetting({ ...label, type: "list" }, list) : list;
    }
    case "harnesses": {
      const list = splitList(text).map((x) => {
        const at = x.indexOf("=");
        if (at < 1) throw new Error("write each as name=exe, separated by commas");
        return { name: x.slice(0, at), exe: x.slice(at + 1) };
      });
      const out = coerceSetting(label, list);
      if (new Set(out.map((h) => providerFromBin(h.exe))).size < 2) throw new Error("list at least two kinds: QA has to run on another one than coding");
      return out;
    }
    case "assign": {
      const names = values.harness.harnesses.map((h) => h.name).sort((a, b) => b.length - a.length);
      const name = names.find((n) => lower === n.toLowerCase() || lower.startsWith(`${n.toLowerCase()} `));
      if (!name) throw new Error(`start with one of your harnesses: ${names.join(", ")}`);
      const out = coerceSetting(label, { harness: name, args: text.slice(name.length) });
      const slot = spec.key.split(".").at(-1);
      const { coding } = values.harness.assign;
      if (slot === "qa" || HARNESS_SLOTS.find((s) => s.key === slot)?.parent === "qa")
        checkHarness({ harnesses: values.harness.harnesses, assign: { ...Object.fromEntries(CATEGORIES.map((c) => [c, coding])), qa: out } });
      return out;
    }
    case "json": {
      const v = parseJson(text);
      const problem = spec.check(v);
      if (problem) throw new Error(problem);
      return v;
    }
    default:
      return coerceSetting(label, text); // int, number, enum: checked against the setting's limits
  }
}

// ---------------------------------------------------------------- the file

/** Break text into lines of at most `width`. */
export function wrap(text, width) {
  const lines = [""];
  for (const w of text.split(" ")) {
    if (lines.at(-1) && lines.at(-1).length + w.length + 1 > width) lines.push(w);
    else lines[lines.length - 1] += `${lines.at(-1) ? " " : ""}${w}`;
  }
  return lines;
}

const typeNote = (s) =>
  [s.type === "enum" && `One of: ${s.options.join(", ")}.`, s.nullable && `null: ${s.none}.`, s.off && '"": off.'].filter(Boolean).join(" ");
const jsKey = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));

function literal(v, indent) {
  const flat = Array.isArray(v)
    ? `[${v.map((x) => literal(x, "")).join(", ")}]`
    : isObj(v)
      ? Object.keys(v).length ? `{ ${Object.entries(v).map(([k, x]) => `${jsKey(k)}: ${literal(x, "")}`).join(", ")} }` : "{}"
      : JSON.stringify(v);
  if (flat.length + indent.length <= 100 || !indent || typeof v !== "object" || v === null) return flat;
  const inner = `${indent}  `;
  const items = Array.isArray(v) ? v.map((x) => literal(x, inner)) : Object.entries(v).map(([k, x]) => `${jsKey(k)}: ${literal(x, inner)}`);
  const [open, close] = Array.isArray(v) ? "[]" : "{}";
  return `${open}\n${items.map((x) => `${inner}${x},\n`).join("")}${indent}${close}`;
}

/** foundary.config.js with every property in `values`, each under a comment that explains it. */
export function renderConfig(values) {
  const specs = new Map(PROPERTIES.map((s) => [s.key, s]));
  const walk = (obj, path, indent) =>
    Object.entries(obj)
      .map(([k, v]) => {
        const key = [...path, k].join(".");
        const spec = specs.get(key);
        if (!spec && isObj(v) && Object.keys(v).length) return `${indent}${jsKey(k)}: {\n${walk(v, [...path, k], `${indent}  `)}${indent}},\n`;
        const comment = spec ? wrap(`${spec.help} ${typeNote(spec)}`.trim(), 106 - indent.length).map((l) => `${indent}// ${l}\n`).join("") : "";
        return `${comment}${indent}${jsKey(k)}: ${literal(v, indent)},\n`;
      })
      .join(path.length ? "" : "\n");
  return `// Software factory configuration, written by \`bun foundary init\`. Edit it freely.
// The dashboard's Settings page saves to foundary.settings.json, which wins over this file.

/** @type {import("foundary").FactoryConfig} */
export default {
${walk(values, [], "  ")}};
`;
}

/** index.d.ts: the type of foundary.config.js. Everything is optional; what is left out keeps its default. */
export function renderTypes() {
  const ts = (s) => {
    const t = { string: "string", int: "number", number: "number", bool: "boolean", strings: "string[]", rules: "string[]", harnesses: "{ name: string; exe: string }[]", assign: "{ harness: string; args: string }" }[s.type];
    return `${s.type === "enum" ? s.options.map((o) => JSON.stringify(o)).join(" | ") : (t ?? s.ts)}${s.nullable ? " | null" : ""}`;
  };
  const tree = {};
  for (const s of PROPERTIES) setPath(tree, s.key, [s]);
  const walk = (o, indent) =>
    Object.entries(o)
      .map(([k, v]) =>
        Array.isArray(v)
          ? `${indent}/** ${`${v[0].help} ${typeNote(v[0])}`.trim().replaceAll("*/", "*\\/")} */\n${indent}${jsKey(k)}?: ${ts(v[0])};\n`
          : `${indent}${jsKey(k)}?: {\n${walk(v, `${indent}  `)}${indent}};\n`,
      )
      .join("");
  return `// Generated from lib/properties.js by \`bun run types\`. Do not edit.\n\n/** The type of foundary.config.js. */\nexport interface FactoryConfig {\n${walk(tree, "  ")}}\n`;
}

if (import.meta.main) await Bun.write(new URL("../index.d.ts", import.meta.url), renderTypes());

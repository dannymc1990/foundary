#!/usr/bin/env bun
// bun foundary <command>   — see `bun foundary help`
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { baseConfig, defaults, loadConfig, merge, normalizeHarness, resolveHarness, ticketAgent, ticketHarness } from "./lib/config";
import { runAgent, setQuiet } from "./lib/runner";
import { CHECKLIST, discoverPrompt, discoveryProgress, startChecklist } from "./lib/discovery";
import { formatGate, runGate } from "./lib/gate";
import { git } from "./lib/git";
import { LINTERS, linterName, linterSetup, writeLinter } from "./lib/linters";
import { openTerminal, select } from "./lib/menu";
import { PROPERTIES, renderConfig } from "./lib/properties";
import { askProperties, initialValues, LITE } from "./lib/wizard";
import { listFiles } from "./lib/impact";
import { accept, loop, monitor, reject, sense, sync, triage, work } from "./lib/loop";
import { spentToday } from "./lib/metrics";
import { create, get, interjections, loadAll, save, setStatus } from "./lib/queue";
import { buildReport, reportMarkdown } from "./lib/report";
import { importRoadmap, resolveRoadmapFile, roadmapStatus } from "./lib/roadmap";
import { ASK_DIR_ENV, ask, askThroughRelay, mergeScribe, scribeAhead } from "./lib/scribe";
import { takeShots } from "./lib/shot";
import { takeSnapshot } from "./lib/snapshot";
import { PACKAGE_DIR, scaffold } from "./lib/scaffold";
import { ensureUi, serveUi, stopRunUi, stopUi } from "./lib/ui";
import { checkoutRoot, FACTORY_DIR, matchesAny, readJson, repoRoot, run, STATE_DIR, stateDir, writeJson } from "./lib/util";

const HELP = `bun foundary <command>

Running
  run [--once] [--no-ui] [--quiet]
                            start the loop (Ctrl-C once = finish running tickets, twice = quit);
                            also opens the dashboard unless --no-ui or ui.auto is false;
                            --quiet hides the agents' step-by-step output (the dashboard shows it)
  stop | pause | resume     graceful stop / stop taking new work / carry on
  status                    queue, spend, what needs you
  ui [--port N]             the dashboard at http://localhost:4400, or the next free port if that is
                            taken (this machine only): live agents, backlog order, review, board,
                            roadmap and report; --port N uses exactly that port
  ui --lan                  also serve it to your network, for a phone: prints a sign-in link;
                            set ui.lan: true in factory.config.js to make run open it that way
  ui --stop                 close the dashboard that run left open

You, in the loop
  add "<title>" [--kind feature|bug|ux|health|garden|docs|chore] [--priority 0-3]
      [--area path,path] [--accept "outcome"]… [--note "context"] [--budget N]
                            features without --accept go to the foreman to be split
  review                    tickets waiting on a branch for you
  accept <id>               rebase, gate and merge a reviewed branch
  reject <id> "<reason>" [--fresh]
                            send it back with your reason (counts against the source); the next
                            attempt fixes the branch, or redoes it from main with --fresh
  import [roadmap.md] [--next N | --keep N] [--dry-run] [--level N] [--bullets]
                            add roadmap items as features, in order, skipping done/imported ones
                            (default: top up to roadmap.keep features in flight)
  roadmap [roadmap.md]      roadmap progress: queued / active / finished / skipped
  note <id> "<text>"        add context or answer a blocked ticket's question
  show <id> | prioritize <id> <0-3> | drop <id>
  retry <id> [--from <branch|commit>]   reopen; --from makes the next attempt start from that work
  ask "<question>" [--human] ask the scribe (via the cache); --human records an FAQ

Pieces of the loop (run by \`run\`, available by hand)
  snapshot                  take a snapshot only
  shot --ticket <id> [--path "/page.html?x=1"] [--steps "…"] [--label name]
                            screenshot the built app for a ticket (shown on its page); steps, comma
                            separated: wait:<ms> click[:x:y] hold:<Key> release:<Key> press:<Key>[:<ms>] eval:<js>
                            shot[:<label>]. Keys are DOM codes (KeyW, ShiftLeft, Space)
  sense                     snapshot + run all sensors (they also verify merged work)
  triage                    let the foreman split features
  work <id>                 run one ticket now
  gate [--staged] [--ticket <id>]   the standards gate on the current checkout
  monitor [--no-agent]      write the report and run the monitor agent on it now
  report                    print the report without saving or acting
  tests report              test files ranked by churn and brittleness signals
  merge-scribe              merge the scribe's atlas/doc commits into main

Setup
  init [--lite] [--linter [biome|eslint|oxlint|none]] [--force]
                            write factory.config.js and wire agents, skills, scripts, hooks and state dirs into
                            this repo. Asks about every option, starting on its default; --lite only asks the
                            app name and main branch. --linter shows just the linter menu, or sets one.
                            --force replaces agents and skills you have with this version's
  discover [--fresh] [--status]
                            (existing repo) map it and fill the atlas — headless discover agent. Ticks off its
                            steps in .agents/discovery-checklist.md and continues from there when run again;
                            --fresh starts over, --status only says how far it got
`;

const cfg = await loadConfig();
const [cmd = "help", ...rest] = process.argv.slice(2);

function opt(name) {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
}
function opts(name) {
  const out = [];
  rest.forEach((a, i) => a === `--${name}` && rest[i + 1] && out.push(rest[i + 1]));
  return out;
}
function has(name) {
  return rest.includes(`--${name}`);
}
function positional() {
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith("--")) {
      if (!["once", "no-ui", "quiet", "human","staged", "no-agent", "dry-run", "bullets", "fresh", "force", "lite"].includes(rest[i].slice(2))) i++;
      continue;
    }
    out.push(rest[i]);
  }
  return out;
}
function need(id) {
  const t = id ? get(id) : null;
  if (!t) {
    console.error(`no ticket ${id ?? ""}`);
    process.exit(1);
  }
  return t;
}

switch (cmd) {
  case "run":
    setQuiet(has("quiet"));
    if (cfg.ui.auto && !has("no-ui")) {
      // Ctrl-C (or the terminal closing) takes the dashboard down with the loop once it exits. A stop
      // pressed in the dashboard leaves it up, so a cycle can be started again from the page.
      let interrupted = false;
      process.on("SIGINT", () => (interrupted = true)); // the loop's own handler decides when to exit
      for (const [sig, code] of [["SIGTERM", 143], ["SIGHUP", 129]])
        process.on(sig, () => {
          interrupted = true;
          process.exit(code);
        });
      process.on("exit", () => interrupted && stopRunUi());
      const ui = await ensureUi(cfg);
      console.log(ui.error ? `(${ui.error})` : `dashboard → ${ui.url}${ui.started ? "" : "  (already open)"}`);
      for (const u of ui.phones ?? []) console.log(`  on your phone → ${u}`);
    }
    await loop(cfg, { once: has("once") });
    break;

  case "ui":
    if (has("stop")) {
      const ui = stopUi();
      console.log(ui ? `dashboard closed (pid ${ui.pid})` : "the dashboard is not running");
    } else await serveUi(cfg, { port: opt("port"), lan: has("lan") || undefined, forRun: has("for-run") });
    break;

  case "stop":
    writeFileSync(join(stateDir(), "STOP"), "");
    console.log("stop requested — running tickets will finish first");
    break;
  case "pause":
    writeFileSync(join(stateDir(), "PAUSED"), "");
    console.log("paused — no new work will start");
    break;
  case "resume":
    rmSync(join(stateDir(), "PAUSED"), { force: true });
    console.log("resumed");
    break;

  case "status": {
    sync(cfg);
    const all = loadAll();
    const by = (s) => all.filter((t) => t.status === s);
    const order = [
      "claimed",
      "open",
      "triage",
      "review",
      "verify",
      "blocked",
      "failed",
      "done",
      "split",
      "dropped",
    ];
    console.log(order.map((s) => `${s} ${by(s).length}`).join(" · "));
    console.log(
      `spent today $${spentToday().toFixed(2)}${cfg.budget.dailyUsd ? ` of $${cfg.budget.dailyUsd}` : ""}`,
    );
    if (existsSync(join(stateDir(), "PAUSED"))) console.log("PAUSED");
    const hold = interjections(cfg, all);
    if (hold.holding) console.log(`HOLDING — ${hold.n} tickets need you (limit ${hold.max}): no new work until you clear some`);
    const ahead = scribeAhead(cfg);
    if (ahead) console.log(`scribe has ${ahead} atlas/doc commit(s) on factory/scribe not yet on main`);
    const show = (title, ts) => {
      if (!ts.length) return;
      console.log(`\n${title}`);
      for (const t of ts.slice(0, 15))
        console.log(
          `  ${t.id}  p${t.priority} ${t.kind.padEnd(7)} ${ticketHarness(t).padEnd(6)} ${t.title}${t.history.at(-1)?.note ? `  — ${t.history.at(-1).note.slice(0, 80)}` : ""}`,
        );
    };
    show("Working", by("claimed"));
    show("Needs you — review", by("review"));
    show("Needs you — blocked", by("blocked"));
    show("Needs you — failed", by("failed"));
    show(
      "Next up",
      by("open").sort((a, b) => b.priority - a.priority),
    );
    show("Waiting for foreman", by("triage"));
    show("Waiting to be verified", by("verify"));
    break;
  }

  case "add": {
    const [title] = positional();
    if (!title) {
      console.error('usage: bun foundary add "<title>" [--kind …] [--accept "…"]…');
      process.exit(1);
    }
    const t = create(
      {
        title,
        kind: opt("kind") ?? "feature",
        priority: opt("priority") ? Number(opt("priority")) : 3,
        area:
          opt("area")
            ?.split(",")
            .map((s) => s.trim())
            .filter(Boolean) ?? [],
        acceptance: opts("accept"),
        notes: opts("note").join("\n") || undefined,
        testBudget: opt("budget") ? Number(opt("budget")) : undefined,
      },
      "human",
    );
    console.log(`${t.id} [${t.status}] [${ticketHarness(t)}] ${t.title}`);
    break;
  }

  case "show": {
    const t = need(positional()[0]);
    const harness = ticketHarness(t);
    console.log(JSON.stringify({ ...t, harness, harnessProvider: resolveHarness(cfg, harness, ticketAgent(t)).name }, null, 2));
    break;
  }
  case "prioritize": {
    const [id, p] = positional();
    const t = need(id);
    t.priority = Math.max(0, Math.min(3, Number(p)));
    save(t);
    console.log(`${t.id} → p${t.priority}`);
    break;
  }
  case "drop": {
    const t = need(positional()[0]);
    setStatus(t, "dropped", "dropped by human");
    console.log(`dropped ${t.id}`);
    break;
  }
  case "note": {
    const [id, ...text] = positional();
    const t = need(id);
    t.notes = `${t.notes ?? ""}\n\nFrom the human: ${text.join(" ")}`.trim();
    save(t);
    console.log(
      `noted on ${t.id}${t.status === "blocked" ? " — run `bun foundary retry " + t.id + "` to send it back to work" : ""}`,
    );
    break;
  }
  case "retry": {
    const t = need(positional()[0]);
    t.attempts = 0;
    const from = opt("from");
    if (from) {
      const sha = git(["rev-parse", "--verify", "--quiet", `${from}^{commit}`]).out.trim();
      if (!sha) throw new Error(`no such branch or commit: ${from}`);
      t.resume = sha;
    }
    setStatus(
      t,
      t.kind === "feature" && !t.acceptance.length ? "triage" : "open",
      "retry requested by human",
    );
    console.log(`${t.id} reopened${t.resume ? ` — next attempt starts from ${t.resume.slice(0, 7)}` : ""}`);
    break;
  }

  case "review": {
    const ts = loadAll().filter((t) => t.status === "review");
    if (!ts.length) console.log("nothing waiting for review");
    for (const t of ts) {
      console.log(
        `${t.id}  [${ticketHarness(t)}] ${t.title}\n  branch: ${t.branch}   diff: git diff ${cfg.mainBranch}...${t.branch}\n  ${t.notes?.split("Worker summary:").pop()?.trim().slice(0, 300) ?? ""}\n`,
      );
    }
    break;
  }
  case "accept":
    await accept(cfg, need(positional()[0]));
    console.log(
      get(positional()[0])?.status === "verify"
        ? "merged — will be verified at the next snapshot"
        : `not merged: ${get(positional()[0])?.history.at(-1)?.note}`,
    );
    break;
  case "reject": {
    const [id, ...reason] = positional();
    const t = need(id);
    reject(cfg, t, reason.join(" ") || "no reason given", { fresh: has("fresh") });
    console.log(t.resume ? `sent back — next attempt fixes ${t.branch}` : "sent back — next attempt starts from main");
    break;
  }

  case "import": {
    const file = resolveRoadmapFile(cfg, positional()[0]);
    const r = importRoadmap(cfg, file, {
      next: opt("next") ? Number(opt("next")) : undefined,
      keep: opt("keep") ? Number(opt("keep")) : undefined,
      dryRun: has("dry-run"),
      level: opt("level") ? Number(opt("level")) : undefined,
      bullets: has("bullets"),
    });
    const verb = has("dry-run") ? "would add" : "added";
    if (!r.added.length)
      console.log(`nothing to import — ${r.active} roadmap feature(s) in flight, ${r.remaining} queued`);
    for (const a of r.added) {
      const it = a.item;
      console.log(
        `${verb} ${a.ticket?.id ?? "-"}  ${it.title}${it.section.length ? `   [${it.section.join(" › ")}]` : ""}`,
      );
      if (has("dry-run")) {
        if (it.acceptance.length) console.log(`    accept: ${it.acceptance.join(" | ")}`);
        if (it.area.length) console.log(`    area: ${it.area.join(", ")}`);
        if (it.notes) console.log(`    note: ${it.notes.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    }
    console.log(`\n${r.remaining} roadmap item(s) still queued after this.`);
    break;
  }
  case "roadmap": {
    const file = resolveRoadmapFile(cfg, positional()[0]);
    const rows = roadmapStatus(file, {
      level: opt("level") ? Number(opt("level")) : undefined,
      bullets: has("bullets"),
    });
    const icon = { finished: "✓", active: "▶", queued: "·", skipped: "–", done: "✓" };
    for (const r of rows)
      console.log(
        `${icon[r.state]} ${r.state.padEnd(8)} ${(r.ticket ?? "").padEnd(16)} ${r.item.title}${r.ticketStatus ? `  (${r.ticketStatus})` : ""}`,
      );
    const n = (s) => rows.filter((r) => r.state === s).length;
    console.log(
      `\n${n("finished")} finished · ${n("active")} active · ${n("queued")} queued · ${n("skipped")} skipped (already done in the file)`,
    );
    break;
  }

  case "ask": {
    const q = positional().join(" ");
    if (!q) {
      console.error('usage: bun foundary ask "<question>"');
      process.exit(1);
    }
    const relay = process.env[ASK_DIR_ENV];
    if (relay && !has("human")) {
      // a sandboxed agent (agy): the factory process answers through a folder in this workspace
      try {
        console.log(await askThroughRelay(relay, q, process.env.FACTORY_AGENT ?? "unknown"));
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
      }
      break;
    }
    console.log(await ask(cfg, q, { human: has("human") }));
    break;
  }

  case "shot": {
    const r = await takeShots(cfg, {
      ticket: opt("ticket") ?? process.env.FACTORY_TICKET,
      path: opt("path"),
      steps: opt("steps"),
      label: opt("label"),
      width: opt("width"),
      height: opt("height"),
      html: opt("html"),
    });
    for (const f of r.saved) console.log(f);
    if (r.skipped.length) console.log(`(fell back to ${r.driver}: ${r.skipped.join("; ")})`);
    if (r.errors.length) console.log(["page errors:", ...r.errors].join("\n"));
    break;
  }
  case "snapshot": {
    const m = await takeSnapshot(cfg);
    console.log(`snapshot → ${m.dir}`);
    break;
  }
  case "sense":
    await sense(cfg);
    break;
  case "triage":
    await triage(cfg);
    break;
  case "work":
    await work(cfg, need(positional()[0]));
    console.log(`${positional()[0]} → ${get(positional()[0])?.status}`);
    break;

  case "gate": {
    // The pre-commit hook runs `gate --staged` on every commit. Only factory agents (spawned with
    // FACTORY_ROLE set, see lib/runner.js) are gated there; a human's own commits go straight through.
    if (has("staged") && !process.env.FACTORY_ROLE) {
      console.log("foundary gate: skipped (commit not made by a factory agent)");
      process.exit(0);
    }
    const ticketId = opt("ticket") ?? process.env.FACTORY_TICKET;
    const ticket = ticketId ? get(ticketId) : null;
    const r = await runGate(cfg, checkoutRoot(), {
      ticket,
      staged: has("staged"),
      protect: process.env.FACTORY_ROLE === "worker" || !!ticket,
    });
    console.log(formatGate(r));
    process.exit(r.ok ? 0 : 1);
  }

  case "monitor":
    console.log(await monitor(cfg, { agent: !has("no-agent"), force: true }));
    break;
  case "report":
    console.log(reportMarkdown(buildReport(cfg)));
    break;

  case "tests": {
    if (positional()[0] !== "report") {
      console.error("usage: bun foundary tests report");
      process.exit(1);
    }
    const root = checkoutRoot();
    const tests = listFiles(root).filter((f) => matchesAny(f, cfg.tests.globs));
    const churn = new Map();
    for (const f of git(["log", "-300", "--name-only", "--format="], root).out.split("\n").filter(Boolean))
      churn.set(f, (churn.get(f) ?? 0) + 1);
    const rows = tests.map((f) => {
      const src = readFileSync(join(root, f), "utf8");
      return {
        file: f,
        churn: churn.get(f) ?? 0,
        cases: (src.match(/^\s*(it|test)(\.each\(.*?\))?\s*\(/gm) ?? []).length,
        spec: (src.match(/\[spec\]/g) ?? []).length,
        snapshots: (src.match(/toMatch(Inline)?Snapshot\(/g) ?? []).length,
        literals: (src.match(/\.(toBe|toEqual|toStrictEqual)\(\s*(-?\d|['"`])/g) ?? []).length,
      };
    });
    rows.sort((a, b) => b.churn - a.churn || b.literals - a.literals);
    console.log("churn = commits touching the file in the last 300; literals = exact-value asserts");
    console.log("file".padEnd(60), "churn cases spec snaps literals");
    for (const r of rows)
      console.log(
        r.file.padEnd(60),
        String(r.churn).padStart(5),
        String(r.cases).padStart(5),
        String(r.spec).padStart(4),
        String(r.snapshots).padStart(5),
        String(r.literals).padStart(8),
      );
    break;
  }

  case "merge-scribe":
    console.log(mergeScribe(cfg) ? "merged" : "nothing to merge (or main is not checked out / conflict)");
    break;

  case "discover": {
    const fresh = has("fresh");
    const p = has("status") ? discoveryProgress() : startChecklist({ fresh });
    if (has("status") || has("checklist")) {
      console.log(p.state === "none" ? "discover has not been run" : `discover: ${p.done} of ${p.total} steps done${p.next ? `, next: ${p.next}` : ""} (${CHECKLIST})`);
      break;
    }
    if (p.state === "done") {
      console.log(`discover is already done (${CHECKLIST}). Run \`bun foundary discover --fresh\` to do it again.`);
      break;
    }
    if (p.done) console.log(`continuing discover: ${p.done} of ${p.total} steps done, next: ${p.next}`);
    const r = await runAgent(cfg, "discover", discoverPrompt(p), { maxTurns: 300 });
    console.log(r.text || r.error);
    const now = discoveryProgress();
    if (now.state !== "done") console.log(`\ndiscover stopped with ${now.done} of ${now.total} steps done. Run \`bun foundary discover\` again to continue.`);
    if (!r.ok || now.state !== "done") process.exitCode = 1;
    break;
  }

  case "init":
    await init();
    break;

  default:
    console.log(HELP);
}

function cancelled() {
  console.log("Cancelled, nothing changed.");
  process.exit(130);
}

/** Run `ask` with the terminal open for single key presses. */
async function withTerminal(ask) {
  const term = openTerminal();
  try {
    return await ask(term);
  } finally {
    term.close();
  }
}

/**
 * What init should write, asked before anything is: { values } for a whole factory.config.js,
 * { linter } to change only that in the one there is, or {} to leave it alone.
 */
async function chooseConfig(root) {
  const file = join(root, "factory.config.js");
  const exists = existsSync(file);
  const canAsk = process.stdin.isTTY && process.stdout.isTTY && !process.env.FACTORY_ROLE;
  const flag = opt("linter");
  const linter = flag && !flag.startsWith("--") ? (linterName(flag) ?? "none") : null;

  if (exists && has("linter")) {
    if (linter) return { linter };
    if (!canAsk) throw new Error("no terminal to ask in: pass --linter biome, eslint, oxlint or none");
    const s = PROPERTIES.find((p) => p.key === "linter");
    const r = await withTerminal((t) =>
      select(t, { title: "Which linter should the factory use?", options: s.options.map((o) => ({ value: o, label: LINTERS[o]?.label ?? "None", hint: s.hints[o] })), initial: cfg.linter ?? "none" }),
    );
    return r.value ? { linter: r.value } : cancelled();
  }

  let values = initialValues(root, git, canAsk ? "biome" : "none");
  if (exists) {
    if (!canAsk) return {};
    const r = await withTerminal((t) =>
      select(t, {
        title: "This repo already has a factory.config.js.",
        options: [
          { value: "keep", label: "Keep it", hint: "only add what is missing around it" },
          { value: "edit", label: "Go through it again", hint: "starts on its current values; rewrites the file, without your own comments" },
        ],
        initial: "keep",
      }),
    );
    if (r.action) cancelled();
    if (r.value === "keep") return {};
    const own = normalizeHarness((await import(file)).default ?? {});
    // e.g. a function or an environment variable read in the file: writing it out would freeze or lose it
    if (/process\.env|Bun\.env|^import\s|=>|\bfunction\b/m.test(readFileSync(file, "utf8").replace(/\/\/.*|"(?:[^"\\]|\\.)*"/g, "")))
      throw new Error("factory.config.js contains code, which init can't write back. Edit it by hand, or move it away and run init again.");
    values = merge(defaults, own);
    values.linter = own.linter ?? "none";
  }
  if (linter) values.linter = linter;
  if (canAsk) {
    const keys = [...LITE, ...(has("lite") ? [] : PROPERTIES.map((p) => p.key).filter((k) => !LITE.includes(k) && !(linter && k === "linter")))];
    values = (await withTerminal((t) => askProperties(t, values, keys))) ?? cancelled();
  } else console.log(`No terminal to ask in: using the defaults, linter ${values.linter}.`);
  return { values, linter: values.linter };
}

/** Install the linter and give the repo a starter config when it has none. */
function setUpLinter(root, name, say) {
  const { packages, config, note } = linterSetup(root, name, join(PACKAGE_DIR, "templates"));
  if (packages.length) {
    console.log(`  installing ${packages.join(", ")}…`);
    const r = run(["bun", "add", "-d", ...packages], { cwd: root });
    if (r.code !== 0) say(`WARNING: could not install the linter. Run: bun add -d ${packages.join(" ")}\n${r.err.trim().slice(-600)}`);
  }
  if (config) {
    writeFileSync(join(root, config.file), config.text);
    say(`created ${config.file}`);
  }
  if (note) say(`NOTE: ${note}`);
}

async function init() {
  const root = repoRoot();
  const { values, linter } = await chooseConfig(root); // first: cancelling must leave the repo untouched
  const conf = values ? baseConfig(values) : cfg;
  const say = (s) => console.log(`  ${s}`);
  console.log("Wiring the factory into", root);

  // agents, skills, shared context and the hooks of both harnesses
  const kit = scaffold(root, { force: has("force") });
  for (const f of [...kit.created.map((f) => `created ${f}`), ...kit.replaced.map((f) => `replaced ${f}`), ...kit.hooks]) say(f);
  if (kit.differ.length) say(`kept your version of: ${kit.differ.join(", ")} (--force replaces them)`);

  // state dir + gitignore
  mkdirSync(join(root, STATE_DIR), { recursive: true });
  const gi = join(root, ".gitignore");
  const giText = existsSync(gi) ? readFileSync(gi, "utf8") : "";
  if (!giText.split(/\r?\n/).includes(`${STATE_DIR}/`)) {
    writeFileSync(gi, `${giText.trimEnd()}\n\n# software factory runtime state\n${STATE_DIR}/\n`);
    say(`.gitignore: ${STATE_DIR}/`);
  }

  // package.json scripts
  const pjPath = join(root, "package.json");
  const pj = readJson(pjPath, { name: root.split("/").pop(), private: true });
  pj.scripts ??= {};
  for (const [k, v] of Object.entries({
    // no `foundary`: that is the package's own bin, and a script breaks on text with parentheses on Windows
    atlas: `bun ${FACTORY_DIR}/atlas.js`,
    gate: `bun ${FACTORY_DIR}/cli.js gate`,
  }))
    if (!pj.scripts[k]) {
      pj.scripts[k] = v;
      say(`package.json script: ${k}`);
    }
  writeJson(pjPath, pj);

  // config + context + standards from templates
  const tpl = (name) => join(PACKAGE_DIR, "templates", name);
  const copy = (from, to) => {
    if (existsSync(join(root, to)) || !existsSync(tpl(from))) return;
    mkdirSync(join(root, to, ".."), { recursive: true });
    writeFileSync(join(root, to), readFileSync(tpl(from), "utf8"));
    say(`created ${to}`);
  };
  const configFile = join(root, "factory.config.js");
  if (values) {
    const had = existsSync(configFile);
    writeFileSync(configFile, renderConfig(values));
    say(`${had ? "rewrote" : "created"} factory.config.js`);
    say(`tests: ${values.tests.fullCmd}`);
    if (existsSync(join(root, values.standards.doc))) say(`standards: ${values.standards.doc}`);
    if (values.roadmap.file) say(`roadmap: ${values.roadmap.file}`);
  } else if (linter && !writeLinter(configFile, linter)) say(`WARNING: could not set the linter in factory.config.js; add this line to it: linter: "${linter}",`);
  if (linter) {
    say(`linter: ${linter}`);
    if (/^\s*lint:\s*["'`]/m.test(readFileSync(configFile, "utf8"))) say("NOTE: factory.config.js also sets gate.lint; that command wins over `linter`");
    setUpLinter(root, linter, say);
  }
  if (!existsSync(join(root, conf.standards.doc))) copy("CODE_STANDARDS.md", conf.standards.doc);

  // atlas + faq skeleton for the scribe
  const atlas = join(root, conf.atlas.dir);
  for (const tier of conf.atlas.tiers) mkdirSync(join(atlas, tier), { recursive: true });
  if (!existsSync(join(atlas, "stamps.json"))) writeFileSync(join(atlas, "stamps.json"), "{}\n");
  if (!existsSync(join(atlas, "README.md")))
    run(["bun", join(PACKAGE_DIR, "atlas.js"), "index"], { cwd: root });
  const faq = join(root, "docs", "faqs", "README.md");
  if (!existsSync(faq)) {
    mkdirSync(join(root, "docs", "faqs"), { recursive: true });
    writeFileSync(
      faq,
      "# FAQ\n\nQuestions people have asked about this codebase, answered by the scribe. One line per entry.\n",
    );
    say("created docs/faqs/README.md");
  }

  // git pre-commit: same gate on staged files, for commits made by factory agents only
  const hooksDir = git(["rev-parse", "--git-path", "hooks"], root).out.trim();
  const pre = join(root, hooksDir, "pre-commit");
  if (hooksDir && !existsSync(pre)) {
    mkdirSync(join(root, hooksDir), { recursive: true });
    writeFileSync(
      pre,
      "#!/bin/sh\n# software factory: gates commits made by factory agents (human commits are skipped)\n[ -n \"$FACTORY_ROLE\" ] || exit 0\nexec bun node_modules/foundary/cli.js gate --staged\n",
    );
    chmodSync(pre, 0o755);
    say("git pre-commit hook → bun foundary gate --staged");
  } else if (existsSync(pre) && !readFileSync(pre, "utf8").includes("factory")) {
    say(`a pre-commit hook already exists; add this line to it yourself: bun node_modules/foundary/cli.js gate --staged`);
  }

  // tool checks
  if (existsSync(join(root, "tsconfig.json")) && conf.gate.typecheck?.includes("tsc") && !existsSync(join(root, "node_modules", "typescript")))
    say("WARNING: the gate runs tsc, which is not installed: bun add -d typescript, or set gate.typecheck to null in factory.config.js");
  if (!Bun.which("git")) say("WARNING: git not found on PATH");
  for (const { name, exe } of conf.harness.harnesses ?? []) {
    const bin = exe.replace(/^["']|["']$/g, "");
    const found = /[\\/]/.test(bin) ? existsSync(bin) : Bun.which(bin);
    if (!found) say(`WARNING: harness ${name} (${bin}) not found`);
  }
  const hasScribe =
    existsSync(join(root, conf.harness.agentsDir, "scribe.md")) ||
    existsSync(join(root, ".claude", "agents", "scribe.md"));
  if (!hasScribe)
    say(`WARNING: ${conf.harness.agentsDir}/scribe.md is missing — the scribe answers every question`);
  console.log(
    "\nNext: commit these files, then `bun foundary discover` (existing repo) or ask the setup agent (new repo).",
  );
}

// `bun foundary ui` — the dashboard. A small local web server over the same state files the CLI uses.
//
//   GET  /                 the page (node_modules/foundary/ui)
//   GET  /api/state        everything the page shows, as JSON (read-only)
//   GET  /api/events       server-sent events: `state` whenever something changes, `steps` as agents work
//   GET  /api/ticket/<id>  one ticket in full: notes, history, runs with their logs, the diff, screenshots
//   GET  /api/shots/<id>/<file>  one of a ticket's screenshots (.foundary/shots/<id>/)
//   GET  /api/images/<id>/<file> an image the human attached to a ticket (.foundary/images/<id>/)
//   GET  /api/chat/<id>    one conversation with the scribe (.foundary/chats/<id>.json)
//   POST /api/…            every change (see `routes` below). Nothing is ever changed by a GET.
//
// By default it listens on 127.0.0.1 only, refuses requests whose Host is not localhost (DNS
// rebinding), and refuses POSTs from other origins or without a JSON body (cross-site forms).
//
// LAN mode (`bun foundary ui --lan`, or ui.lan in factory.config.js) is for viewing it from a phone on
// the same network. It binds every interface and also answers to this machine's LAN addresses. Anyone
// who can reach the port can drive the factory, so every request not from this machine must carry
// the token in .foundary/ui-token: once as ?t=<token> (the printed phone link), which sets a
// cookie and redirects, then by that cookie. Delete the file to sign every phone out.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname as osHostname, networkInterfaces } from "node:os";
import { join, resolve, sep } from "node:path";

import { appRunning } from "./apprunning";
import { chatContext, chatsDir, deleteChat, isChatId, listChats, loadChat, newChat, saveChat } from "./chat";
import { runAgent } from "./runner";
import { refreshSettings, resolveHarness, SETTINGS_FILE, saveSettings, settingsView, ticketAgent, ticketHarness, worktreesDir } from "./config";
import { git, landedTickets, removeWorktree } from "./git";
import { buildImprovements, dismissImprovements, openImprovements } from "./improve";
import { CHECKLIST, discoveryProgress } from "./discovery";
import { attachImage, IMAGE_TYPES, imagePath, isImageFile, linkedImages, MAX_IMAGE_BYTES, unlinkImage } from "./images";
import { accept, reject, requestMonitor } from "./loop";
import { readEvents } from "./metrics";
import { dispatchOrder, placeTicket, unplaceTicket } from "./order";
import { areasOverlap, create, interjections, loadAll, pendingDeps, save, setStatus } from "./queue";
import { buildReport, harnessOf } from "./report";
import { importRoadmap, resolveRoadmapFile, roadmapStatus } from "./roadmap";
import { runsDir } from "./runs";
import { askScribe } from "./scribe";
import { listShots, shotsDir } from "./shot";
import { latestSnapshot } from "./snapshot";
import { readJson, readText, repoRoot, stateDir } from "./util";

const UI_DIR = join(import.meta.dir, "..", "ui");
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
};
const MAX_BODY = 200_000;
const MAX_IMAGE_BODY = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 10_000; // base64 of the largest image, plus the JSON around it
const MAX_PATCH = 400_000;
const STEPS_KEPT = 400;

const flag = (name) => join(stateDir(), name);
// statuses a human may drop (claimed is a worker's; verify, done, split and dropped are past it)
const DROPPABLE = ["open", "triage", "review", "blocked", "failed"];
const mtime = (p) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};
const size = (p) => {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
};
function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- live agent logs

/** Tails .foundary/runs/*.jsonl. Keeps the steps of running agents, only the summary of finished ones. */
function createRunTail(cfg) {
  const runs = new Map(); // id → { id, start, end, steps, offset, n }
  const maxAgeMs = (cfg.harness?.timeoutMs ?? cfg.claude?.timeoutMs ?? 45 * 60_000) + 120_000;

  function read(run) {
    const file = join(runsDir(), `${run.id}.jsonl`);
    let buf;
    try {
      buf = readFileSync(file);
    } catch {
      return [];
    }
    if (buf.length <= run.offset) return [];
    const upTo = buf.lastIndexOf(10); // only whole lines
    if (upTo < run.offset) return [];
    const text = buf.subarray(run.offset, upTo + 1).toString("utf8");
    run.offset = upTo + 1;
    const fresh = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (o.type === "start") run.start = o;
      else if (o.type === "end") run.end = o;
      else if (o.type === "step") {
        const step = { n: run.n++, t: o.t, kind: o.kind, tool: o.tool, text: o.text, sub: !!o.sub };
        run.steps.push(step);
        fresh.push(step);
      }
    }
    if (run.steps.length > STEPS_KEPT) run.steps.splice(0, run.steps.length - STEPS_KEPT);
    return fresh;
  }

  const isActive = (run) =>
    !!run.start && !run.end && alive(run.start.pid) && Date.now() - Date.parse(run.start.t) < maxAgeMs;

  return {
    /** Read what was appended since the last scan. Returns { changed, deltas: [{ id, steps }] }. */
    scan() {
      let changed = false;
      const deltas = [];
      let files = [];
      try {
        files = readdirSync(runsDir())
          .filter((f) => f.endsWith(".jsonl"))
          .sort();
      } catch {}
      const present = new Set(files.map((f) => f.slice(0, -6)));
      for (const id of runs.keys())
        if (!present.has(id)) {
          runs.delete(id);
          changed = true;
        }
      for (const id of present) {
        let run = runs.get(id);
        if (!run) {
          run = { id, start: null, end: null, steps: [], offset: 0, n: 0, active: false };
          runs.set(id, run);
          changed = true;
        }
        if (run.end || run.dead) continue;
        const hadEnd = !!run.end;
        const steps = read(run);
        const active = isActive(run);
        if (active !== run.active || hadEnd !== !!run.end) changed = true;
        run.active = active;
        if (steps.length) deltas.push({ id, steps });
        if (!active && run.start) {
          if (!run.end) run.dead = true; // the process running it went away
          run.steps = [];
        }
      }
      return { changed, deltas };
    },
    list() {
      return [...runs.values()]
        .filter((r) => r.start)
        .map((r) => ({
          id: r.id,
          agent: r.start.agent,
          role: r.start.role,
          ticket: r.start.ticket,
          t: r.start.t,
          resumed: !!r.start.resumed,
          active: r.active,
          end: r.end
            ? { t: r.end.t, ok: r.end.ok, costUsd: r.end.costUsd, turns: r.end.turns, durationMs: r.end.durationMs, error: r.end.error }
            : r.active
              ? null
              : { t: r.start.t, ok: false, error: "interrupted" },
        }));
    },
    active() {
      return [...runs.values()].filter((r) => r.active);
    },
    /** Every step of one run, read from its file (finished runs keep no steps in memory). */
    steps(id) {
      if (!runs.has(id)) return [];
      const copy = { id, start: null, end: null, steps: [], offset: 0, n: 0 };
      read(copy);
      return copy.steps;
    },
  };
}

// ---------------------------------------------------------------- state

function loopInfo() {
  const pid = Number(readText(flag("loop.pid"))) || 0;
  // the pause flag outlives the loop: a stopped loop that is still paused starts nothing when run
  const paused = existsSync(flag("PAUSED"));
  if (!alive(pid)) return { state: "stopped", pid: null, paused };
  if (existsSync(flag("STOP"))) return { state: "stopping", pid, paused };
  if (paused) return { state: "paused", pid, paused };
  return { state: "running", pid, paused };
}

function scribeInfo() {
  const o = readJson(join(flag("locks"), "scribe", "owner"), null);
  return o && alive(o.pid) ? { busySince: new Date(o.t).toISOString() } : null;
}

function latestReports() {
  const dir = flag("reports");
  let names = [];
  try {
    names = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort();
  } catch {}
  const load = (name) => (name ? readJson(join(dir, name), null) : null);
  const last = names.at(-1);
  let proposals = [];
  if (last) {
    const md = readText(join(dir, last.replace(/\.json$/, ".md")));
    const part = md.split(/^## Proposals for you.*$/m)[1] ?? "";
    proposals = part
      .split("\n")
      .map((l) => l.match(/^\s*-\s+(.*)$/)?.[1])
      .filter(Boolean);
  }
  return { name: last?.replace(/\.json$/, "") ?? null, proposals, previous: load(names.at(-2)) };
}

const EVENT_FIELDS = [
  "t", "type", "ticket", "agent", "ok", "costUsd", "turns", "durationMs", "checks", "by", "source", "kind",
  "survived", "question", "hit", "id", "commit", "failingSteps", "reason", "title", "error", "note", "resumed",
];
function slimEvent(e) {
  const o = {};
  for (const k of EVENT_FIELDS)
    if (e[k] !== undefined) o[k] = typeof e[k] === "string" && e[k].length > 300 ? `${e[k].slice(0, 300)}…` : e[k];
  return o;
}

/** The harness a ticket's work runs on: its category (coding / visual / qa) and the provider behind it. */
function ticketHarnessView(cfg, t) {
  const harness = ticketHarness(t);
  return { harness, harnessProvider: resolveHarness(cfg, harness, ticketAgent(t)).name };
}

function signature() {
  const dir = flag("tickets");
  let tickets = "";
  try {
    for (const f of readdirSync(dir)) tickets += `${f}:${mtime(join(dir, f))};`;
  } catch {}
  const list = (p) => {
    try {
      return readdirSync(p).join(",");
    } catch {
      return "";
    }
  };
  return [
    tickets,
    mtime(join(repoRoot(), ".git", "HEAD")), // a checkout, here or in a terminal
    size(flag("events.jsonl")),
    mtime(flag("loop.json")),
    mtime(join(repoRoot(), CHECKLIST)),
    mtime(flag("order.json")),
    mtime(flag("roadmap.json")),
    mtime(flag("improvements.json")),
    mtime(join(repoRoot(), SETTINGS_FILE)),
    existsSync(flag("STOP")),
    existsSync(flag("PAUSED")),
    existsSync(flag("MONITOR")),
    loopInfo().state,
    !!scribeInfo(),
    list(flag("snapshots")),
    (() => {
      try {
        return readdirSync(chatsDir()).map((f) => `${f}:${mtime(join(chatsDir(), f))}`).join(",");
      } catch {
        return "";
      }
    })(),
    list(flag("reports")),
    new Date().toISOString().slice(0, 10), // spend resets at midnight UTC
  ].join("|");
}

// which tickets have landed on main: one git log, redone only when main's ref moves
let landedCache = { key: null, map: new Map() };
function landedOnMain(cfg) {
  const key = [join(".git", "refs", "heads", ...cfg.mainBranch.split("/")), join(".git", "packed-refs")].map((p) => mtime(join(repoRoot(), p))).join(":");
  if (landedCache.key !== key) landedCache = { key, map: landedTickets(cfg.mainBranch) };
  return landedCache.map;
}

function buildState(cfg, ctx) {
  const all = loadAll();
  const ids = new Set(all.map((t) => t.id));
  const events = readEvents();
  const day = new Date().toISOString().slice(0, 10);
  const cost = {};
  let spend = 0;
  // everything the factory's agents have ever cost, from the whole event log
  const lifetime = { usd: 0, runs: 0, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, byHarness: {} };
  for (const e of events) {
    if (e.type !== "agent_run") continue;
    const c = Number(e.costUsd) || 0;
    if (e.ticket) cost[e.ticket] = (cost[e.ticket] ?? 0) + c;
    if (e.t.startsWith(day)) spend += c;
    lifetime.usd += c;
    lifetime.runs++;
    lifetime.input += Number(e.inputTokens) || 0;
    lifetime.output += Number(e.outputTokens) || 0;
    lifetime.cacheRead += Number(e.cacheReadTokens) || 0;
    lifetime.cacheWrite += Number(e.cacheWriteTokens) || 0;
    const h = harnessOf(e);
    const hl = (lifetime.byHarness[h.key] ??= { ...h, usd: 0, estimated: 0, runs: 0, tokens: 0 });
    hl.usd += c;
    if (e.costSource === "estimated") hl.estimated += c;
    hl.runs++;
    hl.tokens += ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"].reduce((s, k) => s + (Number(e[k]) || 0), 0);
  }
  lifetime.tokens = lifetime.input + lifetime.output + lifetime.cacheRead + lifetime.cacheWrite;

  const busy = all.filter((t) => t.status === "claimed");
  let nextShown = false;
  const backlog = dispatchOrder(all.filter((t) => t.status === "open")).map(({ t, auto }) => {
    const hit = busy.find((b) => areasOverlap(b.area, t.area));
    const waiting = pendingDeps(t, all);
    let hint = "queued";
    if (t.attempts >= cfg.queue.maxAttempts) hint = "exhausted";
    else if (waiting.length) return { id: t.id, auto, hint: "waiting", waitingOn: waiting.map((d) => d.id) };
    else if (hit) hint = "busy";
    else if (!nextShown) {
      nextShown = true;
      hint = "next";
    }
    return { id: t.id, auto, hint, busyWith: hit?.title };
  });

  let roadmap = { file: cfg.roadmap.file, rows: [], error: null };
  if (cfg.roadmap.file) {
    try {
      roadmap.rows = roadmapStatus(resolveRoadmapFile(cfg)).map((r) => ({
        title: r.item.title,
        section: r.item.section,
        state: r.state,
        ticket: r.ticket,
        ticketStatus: r.ticketStatus,
      }));
    } catch (e) {
      roadmap.error = e.message;
    }
  }

  // a running loop that is holding new work because too much waits on the human
  const hold = interjections(cfg, all);
  const loop = loopInfo();
  if (loop.state === "running" && hold.holding) loop.state = "waiting";

  const snap = latestSnapshot();
  const saved = latestReports();
  for (const [k, o] of ctx.ops) if (o.state !== "running" && Date.now() - o.t > 60_000) ctx.ops.delete(k);

  return {
    repo: repoRoot().split(/[\\/]/).pop(),
    host: ctx.host,
    pid: process.pid,
    code: ctx.code,
    lan: ctx.lan,
    cfg: {
      workers: cfg.workers,
      mergeMode: cfg.mergeMode,
      mainBranch: cfg.mainBranch,
      currentBranch: git(["rev-parse", "--abbrev-ref", "HEAD"]).out.trim(),
      maxAttempts: cfg.queue.maxAttempts,
      maxInterjections: cfg.queue.maxInterjections,
      dailyUsd: cfg.budget.dailyUsd,
      testBudget: cfg.gate.testBudget,
      snapshotAuto: cfg.snapshot.auto !== false,
      everyMinutes: cfg.snapshot.everyMinutes,
      everyMerged: cfg.snapshot.everyMerged,
      everyCompleted: cfg.monitor.everyCompleted,
      configured: existsSync(join(repoRoot(), "factory.config.js")),
      appUrl: cfg.ui?.appUrl ?? null,
      appRunning: ctx.appRunning,
      appName: cfg.ui?.appName || "factory",
      appImage: appImageUrl(cfg.ui?.appImage),
    },
    loop: { ...loop, cycle: ctx.cycleRunning(), monitor: ctx.monitorRequested() },
    discovering: ctx.discovering(),
    discovery: discoveryProgress(),
    hold,
    settings: settingsView(cfg),
    loopState: readJson(flag("loop.json"), { mergedSinceSnapshot: 0, completedSinceMonitor: 0 }),
    spend,
    lifetime,
    snapshot: snap
      ? { id: snap.id, t: snap.t, commit: snap.commit, failing: snap.steps.filter((s) => s.exitCode !== 0).map((s) => s.name) }
      : null,
    scribe: scribeInfo(),
    chats: listChats().map((c) => ({ ...c, pending: c.pending && ctx.asking.has(c.id) })),
    tickets: all.map((t) => ({
      id: t.id,
      title: t.title,
      kind: t.kind,
      ...ticketHarnessView(cfg, t),
      status: t.status,
      priority: t.priority,
      area: t.area,
      attempts: t.attempts,
      source: t.source,
      parent: t.parent,
      dependsOn: t.dependsOn ?? [],
      // other tickets its notes name by id: a looser link than dependsOn, drawn on the graph
      mentions: [...new Set((t.notes ?? "").match(/\bt-[a-z0-9]+\b/g) ?? [])].filter((id) => id !== t.id && ids.has(id)),
      branch: t.branch,
      acceptance: t.acceptance.length,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      // when it last became done: updatedAt moves on any later save (a note, an image), this doesn't
      doneAt: t.status === "done" ? (t.history.findLast((h) => h.status === "done")?.t ?? t.updatedAt) : undefined,
      last: t.history.at(-1),
      cost: cost[t.id] ?? 0,
    })),
    backlog,
    runs: ctx.runs.list().slice(-60),
    events: events.slice(-80).map(slimEvent),
    roadmap,
    report: { live: buildReport(cfg), saved: saved.name, proposals: saved.proposals, previous: saved.previous },
    improvements: buildImprovements({ tickets: all, events, landed: landedOnMain(cfg) }),
    ops: Object.fromEntries(ctx.ops),
  };
}

// ---------------------------------------------------------------- app logo (ui.appImage)

const isImageUrl = (s) => /^(https?:|data:image\/)/i.test(s);

/** ui.appImage as a repo file the dashboard may serve: an image inside the repo that exists, else null. */
function appImageFile(image) {
  if (typeof image !== "string" || !image || isImageUrl(image) || !isImageFile(image.split(/[\\/]/).pop())) return null;
  const root = resolve(repoRoot());
  const path = resolve(root, image);
  if (!path.startsWith(root + sep) || !existsSync(path)) return null;
  return path;
}

/** Where the page loads ui.appImage from: the URL itself, the repo file's route, or null for the letter. */
function appImageUrl(image) {
  if (typeof image === "string" && isImageUrl(image)) return image;
  return appImageFile(image) ? "/api/app-image" : null;
}

// ---------------------------------------------------------------- one ticket

function ticketDiff(cfg, t) {
  const parse = (numstat) =>
    numstat
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [add, del, ...path] = l.split("\t");
        return { path: path.join("\t"), add: Number(add) || 0, del: Number(del) || 0 };
      });
  const cut = (patch) => ({ patch: patch.slice(0, MAX_PATCH), truncated: patch.length > MAX_PATCH });

  if (t.branch && git(["rev-parse", "--verify", "--quiet", t.branch]).code === 0) {
    const range = `${cfg.mainBranch}...${t.branch}`;
    const files = parse(git(["diff", "--numstat", range]).out);
    if (files.length) return { ref: range, files, ...cut(git(["diff", range]).out) };
  }
  // merged: the branch is gone, the commits carry the ticket id
  const shas = git(["log", cfg.mainBranch, "--fixed-strings", `--grep=factory(${t.id}):`, "--format=%H"])
    .out.split("\n")
    .filter(Boolean)
    .reverse();
  if (!shas.length) return null;
  const files = new Map();
  for (const f of parse(git(["show", "--format=", "--numstat", ...shas]).out)) {
    const o = files.get(f.path) ?? { path: f.path, add: 0, del: 0 };
    o.add += f.add;
    o.del += f.del;
    files.set(f.path, o);
  }
  return {
    ref: `merged · ${shas.map((s) => s.slice(0, 7)).join(" ")}`,
    files: [...files.values()],
    ...cut(git(["show", "--format=", "--patch", ...shas]).out),
  };
}

function ticketDetail(cfg, ctx, id) {
  const all = loadAll();
  const t = all.find((x) => x.id === id);
  if (!t) throw new HttpError(404, `no ticket ${id}`);
  const runs = ctx.runs
    .list()
    .filter((r) => r.ticket === id)
    .slice(-6)
    .map((r) => ({ ...r, steps: ctx.runs.steps(r.id).slice(-STEPS_KEPT) }));
  return {
    ticket: { ...t, ...ticketHarnessView(cfg, t) },
    events: readEvents()
      .filter((e) => e.ticket === id)
      .map(slimEvent),
    runs,
    diff: ticketDiff(cfg, t),
    shots: listShots(id),
    images: linkedImages(t),
  };
}

// ---------------------------------------------------------------- changes (POST only)

function need(id) {
  const t = /^t-[a-z0-9]+$/.test(id ?? "") ? loadAll().find((x) => x.id === id) : null;
  if (!t) throw new HttpError(404, `no ticket ${id}`);
  return t;
}
const text = (v, max = 20_000) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const list = (v) => (Array.isArray(v) ? v.map((s) => text(s, 2000)).filter(Boolean) : []);

/** A chat whose last answer is still marked pending though nothing here is working on it: the server restarted. */
function settleChat(ctx, c) {
  const last = c?.messages.at(-1);
  if (last?.pending && !ctx.asking.has(c.id)) {
    delete last.pending;
    last.error = "No answer: the dashboard stopped before the scribe finished. Ask again.";
    saveChat(c);
  }
  return c;
}

function routes(cfg, ctx) {
  const KINDS = ["feature", "bug", "ux", "health", "garden", "docs", "chore"];
  const addNote = (t, body) => {
    const note = text(body.text);
    if (!note) throw new HttpError(400, "the note is empty");
    t.notes = `${t.notes ?? ""}\n\nFrom the human: ${note}`.trim();
    save(t);
  };
  // accept merges in its own worktree and reject can delete the branch: neither works while it is checked out here
  const notCheckedOut = (t) => {
    if (t.branch && git(["rev-parse", "--abbrev-ref", "HEAD"]).out.trim() === t.branch)
      throw new HttpError(409, `${t.branch} is checked out: switch back to ${cfg.mainBranch} first`);
  };
  const reopen = (t) => {
    t.attempts = 0;
    setStatus(t, t.kind === "feature" && !t.acceptance.length ? "triage" : "open", "retry requested by human");
  };

  return {
    "loop/pause": () => writeFileSync(flag("PAUSED"), ""),
    "loop/resume": () => rmSync(flag("PAUSED"), { force: true }),
    "loop/stop": () => {
      if (loopInfo().state === "stopped") throw new HttpError(409, "the loop is not running");
      writeFileSync(flag("STOP"), "");
    },
    "loop/cycle": () => ctx.startCycle(),
    "loop/monitor": () => ctx.startMonitor(),

    settings: (_, body) => {
      if (typeof body.values !== "object" || body.values === null || Array.isArray(body.values)) throw new HttpError(400, "send { values: { key: value } }");
      try {
        return { settings: saveSettings(cfg, body.values) };
      } catch (e) {
        throw new HttpError(400, e.message);
      }
    },

    tickets: (_, body) => {
      const title = text(body.title, 300);
      if (!title) throw new HttpError(400, "a ticket needs a title");
      const t = create(
        {
          title,
          kind: KINDS.includes(body.kind) ? body.kind : "feature",
          priority: Number.isFinite(Number(body.priority)) ? Number(body.priority) : 3,
          area: list(body.area),
          acceptance: list(body.acceptance),
          atlas: list(body.atlas).length ? list(body.atlas) : undefined,
          notes: text(body.notes) || undefined,
        },
        "human",
      );
      return { id: t.id, status: t.status };
    },

    "tickets/:id/priority": (id, body) => {
      const t = need(id);
      const p = Math.round(Number(body.priority));
      if (!(p >= 0 && p <= 3)) throw new HttpError(400, "priority is 0 to 3");
      t.priority = p;
      save(t);
      unplaceTicket(t.id); // a new priority slots the ticket in again
    },
    "tickets/:id/move": (id, body) => {
      const open = loadAll().filter((t) => t.status === "open");
      const where =
        typeof body.before === "string"
          ? { before: body.before }
          : body.position !== undefined
            ? { position: body.position }
            : body.end
              ? { end: true }
              : {};
      if (!placeTicket(open, need(id).id, where)) throw new HttpError(409, "only open tickets have a place in the backlog");
    },
    "tickets/:id/note": (id, body) => {
      const t = need(id);
      addNote(t, body);
      if (body.retry && ["blocked", "failed"].includes(t.status)) reopen(t);
    },
    "tickets/:id/drop": (id) => {
      const t = need(id);
      if (t.status === "claimed") throw new HttpError(409, "a worker is on this ticket; stop the loop first");
      setStatus(t, "dropped", "dropped by human");
    },
    // the Improvements page: dismiss suggestions once handled (or bring them back with restore)
    "improvements/dismiss": (_, body) => {
      const ids = list(body.ids);
      if (!ids.length) throw new HttpError(400, "send { ids: [suggestion id, …] }");
      dismissImprovements(ids, { restore: body.restore === true });
      return { dismissed: body.restore === true ? 0 : ids.length };
    },
    // a suggestion's page was opened: it stops showing as new
    "improvements/open": (_, body) => {
      const ids = list(body.ids);
      if (!ids.length) throw new HttpError(400, "send { ids: [suggestion id, …] }");
      openImprovements(ids);
      return { opened: ids.length };
    },
    // drop every ticket in one status, or just `ids` among them (never one a worker holds)
    "tickets/drop-all": (_id, body) => {
      const status = String(body.status ?? "");
      if (!DROPPABLE.includes(status)) throw new HttpError(400, `only ${DROPPABLE.join(", ")} tickets can be dropped`);
      const only = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids.map(String)) : null;
      const ts = loadAll().filter((t) => t.status === status && (!only || only.has(t.id)));
      for (const t of ts) setStatus(t, "dropped", "dropped by human (drop all)");
      return { dropped: ts.length };
    },
    "tickets/:id/retry": (id) => reopen(need(id)),
    // images: attach one (a data: URL in `data`) or unlink one (deletes the file too)
    "tickets/:id/images": (id, body) => {
      try {
        return { image: attachImage(need(id), { name: text(body.name, 200), data: body.data }) };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, e.message);
      }
    },
    "tickets/:id/unlink-image": (id, body) => {
      if (!unlinkImage(need(id), String(body.file ?? ""))) throw new HttpError(404, "this ticket has no such image");
    },
    "tickets/:id/accept": (id) => {
      const t = need(id);
      if (t.status !== "review" || !t.branch) throw new HttpError(409, "this ticket is not waiting for review");
      notCheckedOut(t);
      // rebase → gate → merge takes a while: answer now, report through the state stream
      ctx.op(`accept:${t.id}`, async () => {
        await accept(cfg, t);
        const after = need(t.id);
        if (after.status !== "verify") throw new Error(`not merged: ${after.history.at(-1)?.note ?? "unknown"}`);
        return "merged; it will be verified at the next snapshot";
      });
    },
    // Switch the repo's own checkout to a ticket's branch to try it out (`back` returns to main).
    // Only from a clean tree, so nothing of the human's is carried along or lost.
    "tickets/:id/checkout": async (id, body) => {
      const t = need(id);
      const target = body.back ? cfg.mainBranch : t.branch;
      if (!body.back && (t.status !== "review" || !t.branch)) throw new HttpError(409, "this ticket has no branch waiting for review");
      if (!body.back && ctx.ops.get(`accept:${t.id}`)?.state === "running") throw new HttpError(409, "this ticket is being merged");
      if (git(["rev-parse", "--verify", "--quiet", target]).code !== 0) throw new HttpError(409, `branch ${target} does not exist`);
      const current = git(["rev-parse", "--abbrev-ref", "HEAD"]).out.trim();
      if (current === target) return { branch: target };
      const dirty = git(["status", "--porcelain"]).out.trim();
      if (dirty) {
        const n = dirty.split("\n").length;
        throw new HttpError(409, `${current} has ${n} uncommitted change${n === 1 ? "" : "s"}: commit or stash first`);
      }
      // the worker's worktree may still hold the branch, and git checks a branch out in one place only
      if (!body.back && existsSync(join(worktreesDir(cfg), t.id))) await removeWorktree(cfg, t.id);
      const r = git(["checkout", target]);
      if (r.code !== 0) throw new HttpError(409, `git checkout failed: ${(r.err || r.out).trim().split("\n")[0]}`);
      return { branch: target };
    },
    "tickets/:id/reject": (id, body) => {
      const t = need(id);
      if (t.status !== "review") throw new HttpError(409, "this ticket is not waiting for review");
      notCheckedOut(t);
      const reason = text(body.reason, 4000);
      if (!reason) throw new HttpError(400, "say what is wrong: the worker reads it on its next attempt");
      reject(cfg, t, reason, { fresh: !!body.fresh });
    },

    // Ask the scribe in a chat (a new one without `chat`). Answers come back through the state stream.
    "scribe/ask": (_, body) => {
      const question = text(body.text, 8000);
      if (!question) throw new HttpError(400, "the question is empty");
      let c;
      if (body.chat) {
        c = settleChat(ctx, loadChat(String(body.chat)));
        if (!c) throw new HttpError(404, "no such chat");
        if (ctx.asking.has(c.id)) throw new HttpError(409, "the scribe is still answering in this chat");
      } else c = newChat(question);
      const context = chatContext(c);
      const t = new Date().toISOString();
      c.messages.push({ role: "you", text: question, t }, { role: "scribe", text: "", t, pending: true });
      saveChat(c);
      ctx.asking.add(c.id);
      const started = Date.now();
      askScribe(cfg, question, { human: true, cache: true, asker: "human (dashboard)", context: context || undefined })
        .then(
          (a) => {
            const { answer, ...meta } = a;
            return { text: answer, meta: { ...meta, durationMs: Date.now() - started } };
          },
          (e) => ({ text: "", error: e.message }),
        )
        .then((reply) => {
          ctx.asking.delete(c.id);
          const now = loadChat(c.id);
          if (!now) return; // deleted while it was answering
          const last = now.messages.at(-1);
          if (last?.pending) {
            delete last.pending;
            Object.assign(last, reply, { t: new Date().toISOString() });
          } else now.messages.push({ role: "scribe", ...reply, t: new Date().toISOString() });
          saveChat(now);
        });
      return { chat: c.id };
    },
    "scribe/delete": (_, body) => {
      const id = String(body.chat ?? "");
      if (ctx.asking.has(id)) throw new HttpError(409, "the scribe is still answering in this chat");
      if (!deleteChat(id)) throw new HttpError(404, "no such chat");
    },

    "roadmap/import": (_, body) => {
      const r = importRoadmap(cfg, resolveRoadmapFile(cfg), { next: Math.max(1, Math.min(5, Number(body.next) || 1)) });
      return { added: r.added.map((a) => ({ id: a.ticket?.id, title: a.item.title })), remaining: r.remaining };
    },

    discover: (_, body) => ctx.startDiscover({ fresh: !!body.fresh }),

    start: (_, body) => {
      const prompt = text(body.prompt);
      if (!prompt) throw new HttpError(400, "describe what you want first");
      if (body.mode === "setup") {
        if (existsSync(join(repoRoot(), "factory.config.js")))
          throw new HttpError(409, "this repo is already set up: factory.config.js exists");
        ctx.op("setup", async () => {
          const r = await runAgent(cfg, "setup", `Run headlessly; do not wait for answers.\n\nFrom the human:\n${prompt}`, { maxTurns: 200 });
          if (!r.ok) throw new Error(r.error ?? "setup failed");
          return "setup finished: review factory.config.js";
        });
        return {};
      }
      // discovery: the idea goes to triage as a feature; the foreman explores the code and splits it
      const first = prompt.split("\n")[0].trim();
      const t = create(
        { title: first.length > 90 ? `${first.slice(0, 89)}…` : first, kind: "feature", notes: prompt, acceptance: [] },
        "human",
      );
      return { id: t.id, status: t.status };
    },
  };
}

// ---------------------------------------------------------------- the server

const PORT_TRIES = 20;

/**
 * Call `serve(port)` on the first free port from `first` up, so the dashboards of several projects can
 * be open at once. With `exact` only `first` will do. Throws when none is free.
 */
export function onFreePort(first, serve, { exact = false } = {}) {
  const last = exact ? first : Math.min(first + PORT_TRIES - 1, 65_535);
  for (let port = first; ; port++) {
    try {
      return serve(port);
    } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
      if (port >= last) throw new Error(exact ? `port ${first} is in use` : `ports ${first} to ${last} are all in use`);
    }
  }
}

export async function serveUi(cfg, opts = {}) {
  const lan = !!(opts.lan ?? cfg.ui?.lan);
  const open = await ownDashboard();
  if (open && (!Number(opts.port) || Number(opts.port) === open.port)) {
    const outdated = open.state.code !== codeStamp() || !!open.state.lan !== lan;
    console.log(`factory dashboard → http://localhost:${open.port}  (already open)`);
    if (outdated) console.log("  it was started with other settings or older code: bun foundary ui --stop, then start it again");
    return null;
  }
  // filled in once the port is known, below
  const hosts = new Set();
  const origins = new Set();
  if (lan) uiToken(); // make it now, so the printed links work
  const clients = new Set();
  const enc = new TextEncoder();
  let cycle = null;
  let monitorRun = null;
  let dirty = true;
  const checkApp = async () => {
    const up = await appRunning(cfg.ui?.appUrl);
    if (up !== ctx.appRunning) dirty = true;
    ctx.appRunning = up;
  };

  const ctx = {
    host: null, // set once the port is known
    code: codeStamp(),
    lan,
    runs: createRunTail(cfg),
    ops: new Map(),
    asking: new Set(), // chats the scribe is answering in right now
    appRunning: false, // something answers at ui.appUrl
    cycleRunning: () => !!cycle,
    /** A discover run is going, started here or in a terminal. */
    discovering: () => ctx.ops.get("discover")?.state === "running" || ctx.runs.active().some((r) => r.start.agent === "discover"),
    monitorRequested: () => !!monitorRun || (existsSync(flag("MONITOR")) && loopInfo().state !== "stopped"),
    /** Track a slow change so the page can show it running, then its outcome. */
    op(key, fn) {
      if (ctx.ops.get(key)?.state === "running") throw new HttpError(409, "already in progress");
      ctx.ops.set(key, { state: "running", t: Date.now() });
      dirty = true;
      Promise.resolve()
        .then(fn)
        .then(
          (message) => ctx.ops.set(key, { state: "done", message, t: Date.now() }),
          (e) => ctx.ops.set(key, { state: "error", message: e.message, t: Date.now() }),
        )
        .finally(() => {
          dirty = true;
        });
    },
    startCycle() {
      if (cycle || loopInfo().state !== "stopped") throw new HttpError(409, "the loop is already running");
      if (loopInfo().paused) throw new HttpError(409, "the loop is paused: resume it first");
      const out = Bun.file(flag("ui-cycle.log"));
      cycle = Bun.spawn([process.execPath, join(import.meta.dir, "..", "cli.js"), "run", "--once", "--no-ui"], {
        windowsHide: true,
        cwd: repoRoot(),
        stdin: "ignore",
        stdout: out,
        stderr: out,
      });
      dirty = true;
      cycle.exited.finally(() => {
        cycle = null;
        dirty = true;
      });
    },
    /** Map the repo (`bun foundary discover`). Its own process: it outlives this dashboard. */
    startDiscover({ fresh }) {
      ctx.runs.scan();
      if (ctx.discovering()) throw new HttpError(409, "discover is already running");
      if (loopInfo().state !== "stopped" || cycle) throw new HttpError(409, "stop the loop first: discover edits the checkout it merges into");
      if (!fresh && discoveryProgress().state === "done") throw new HttpError(409, "discover is already done: choose to run it again");
      const started = Date.now();
      ctx.op("discover", async () => {
        const out = Bun.file(flag("ui-discover.log"));
        const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "cli.js"), "discover", ...(fresh ? ["--fresh"] : [])], {
          windowsHide: true,
          cwd: repoRoot(),
          stdin: "ignore",
          stdout: out,
          stderr: out,
          detached: true,
        });
        const code = await child.exited;
        if (mtime(flag("discovery-abort.md")) >= started) throw new Error("it stopped with questions for you: read .foundary/discovery-abort.md");
        const p = discoveryProgress();
        if (code !== 0) throw new Error(`it stopped with ${p.done} of ${p.total} steps done; run it again to continue (see .foundary/ui-discover.log)`);
        return "finished: review and commit what it wrote (report in .foundary/ui-discover.log)";
      });
    },
    /** A running loop picks the request up on its next poll; otherwise run the monitor on its own. */
    startMonitor() {
      const looping = loopInfo().state !== "stopped" || !!cycle;
      if (monitorRun || (looping && existsSync(flag("MONITOR"))))
        throw new HttpError(409, "a monitor run is already requested");
      if (looping) return requestMonitor();
      rmSync(flag("MONITOR"), { force: true }); // left behind by a loop that stopped first
      const out = Bun.file(flag("ui-monitor.log"));
      monitorRun = Bun.spawn([process.execPath, join(import.meta.dir, "..", "cli.js"), "monitor"], {
        windowsHide: true,
        cwd: repoRoot(),
        stdin: "ignore",
        stdout: out,
        stderr: out,
      });
      dirty = true;
      monitorRun.exited.finally(() => {
        monitorRun = null;
        dirty = true;
      });
    },
  };
  const handlers = routes(cfg, ctx);

  let state = null;
  let lastSig = "";
  const send = (c, name, data) => {
    try {
      c.enqueue(enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
    } catch {
      clients.delete(c);
    }
  };
  function refresh() {
    if (refreshSettings(cfg)) dirty = true; // factory.settings.json edited here, by hand or by git
    const { changed, deltas } = ctx.runs.scan();
    const sig = signature();
    if (dirty || changed || sig !== lastSig || !state) {
      dirty = false;
      lastSig = sig;
      try {
        state = buildState(cfg, ctx);
      } catch (e) {
        console.error(`ui: could not read the factory state: ${e.message}`);
        return;
      }
      for (const c of clients) send(c, "state", state);
    }
    for (const d of deltas) for (const c of clients) send(c, "steps", d);
  }
  await checkApp();
  setInterval(refresh, 1000);
  setInterval(checkApp, 3000);
  setInterval(() => {
    for (const c of clients) {
      try {
        c.enqueue(enc.encode(": ping\n\n"));
      } catch {
        clients.delete(c);
      }
    }
  }, 15_000);

  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });

  function stream(req) {
    let me;
    const body = new ReadableStream({
      start(c) {
        me = c;
        clients.add(c);
        send(c, "state", state);
        for (const r of ctx.runs.active()) send(c, "steps", { id: r.id, steps: r.steps, reset: true });
      },
      cancel() {
        clients.delete(me);
      },
    });
    req.signal.addEventListener("abort", () => clients.delete(me));
    return new Response(body, {
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
    });
  }

  async function post(req, path) {
    // same-origin, JSON only: a page on another site cannot send this without a preflight we never answer
    const origin = req.headers.get("origin");
    const site = req.headers.get("sec-fetch-site");
    if ((origin && !origins.has(origin)) || (site && site !== "same-origin" && site !== "none"))
      throw new HttpError(403, "cross-origin requests are refused");
    if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json"))
      throw new HttpError(415, "send application/json");
    const max = /^tickets\/[^/]+\/images$/.test(path) ? MAX_IMAGE_BODY : MAX_BODY;
    if (Number(req.headers.get("content-length") ?? 0) > max) throw new HttpError(413, "body too large");
    let body;
    try {
      const raw = await req.text();
      if (raw.length > max) throw new HttpError(413, "body too large");
      body = raw ? JSON.parse(raw) : {};
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, "the body is not valid JSON");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "send a JSON object");

    const parts = path.split("/");
    const key = parts[0] === "tickets" && parts.length === 3 ? `tickets/:id/${parts[2]}` : path;
    const handler = Object.hasOwn(handlers, key) ? handlers[key] : null;
    if (!handler) {
      // the page is read from disk on every load but this server keeps the routes it started with
      if (codeStamp() !== ctx.code)
        throw new HttpError(404, "no such action: this dashboard predates a factory change, restart it (bun foundary ui --stop, then bun foundary ui)");
      throw new HttpError(404, "no such action");
    }
    const result = (await handler(parts[1], body)) ?? {};
    dirty = true;
    refresh();
    return json({ ok: true, ...result });
  }

  const serverOptions = {
    hostname: lan ? "0.0.0.0" : "127.0.0.1",
    idleTimeout: 0, // event streams stay open
    async fetch(req, srv) {
      const url = new URL(req.url);
      try {
        if (!hosts.has((req.headers.get("host") ?? "").toLowerCase()))
          throw new HttpError(403, lan ? "unknown host: open the phone link the dashboard printed" : "this server only answers to localhost");
        if (lan && !isLoopback(srv.requestIP(req)?.address)) {
          // read each time, so deleting .foundary/ui-token signs every phone out at once
          const token = readText(flag("ui-token"))?.trim();
          const given = url.searchParams.get("t");
          if (given !== null) {
            if (!sameToken(given, token)) throw new HttpError(401, "wrong token: open the phone link the dashboard printed");
            url.searchParams.delete("t");
            return new Response(null, {
              status: 302,
              headers: {
                Location: url.pathname + url.search,
                "Set-Cookie": `factory_t=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`,
              },
            });
          }
          if (!sameToken(cookie(req, "factory_t"), token)) throw new HttpError(401, "not signed in: open the phone link the dashboard printed");
        }
        const api = url.pathname.startsWith("/api/") ? url.pathname.slice(5).replace(/\/+$/, "") : null;

        if (req.method === "POST") {
          if (api === null) throw new HttpError(404, "not found");
          return await post(req, api);
        }
        if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "use GET to read and POST to change");

        if (api === "state") return json(state);
        if (api === "events") return stream(req);
        if (api?.startsWith("ticket/")) return json(ticketDetail(cfg, ctx, api.slice(7)));
        if (api?.startsWith("chat/")) {
          const c = isChatId(api.slice(5)) ? settleChat(ctx, loadChat(api.slice(5))) : null;
          if (!c) throw new HttpError(404, "no such chat");
          return json(c);
        }
        if (api?.startsWith("shots/")) {
          const [, id, file] = api.split("/");
          if (!/^t-[a-z0-9]+$/.test(id ?? "") || !/^[\w.-]+\.png$/i.test(file ?? "")) throw new HttpError(404, "not found");
          const path = join(shotsDir(id), file);
          if (!existsSync(path)) throw new HttpError(404, "not found");
          return new Response(Bun.file(path), {
            headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" },
          });
        }
        if (api === "app-image") {
          const path = appImageFile(cfg.ui?.appImage);
          if (!path) throw new HttpError(404, "not found");
          return new Response(Bun.file(path), {
            headers: { "Content-Type": IMAGE_TYPES[path.split(".").pop().toLowerCase()], "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" },
          });
        }
        if (api?.startsWith("images/")) {
          const [, id, file] = api.split("/");
          if (!/^t-[a-z0-9]+$/.test(id ?? "") || !isImageFile(file)) throw new HttpError(404, "not found");
          const path = imagePath(id, file);
          if (!existsSync(path)) throw new HttpError(404, "not found");
          return new Response(Bun.file(path), {
            headers: { "Content-Type": IMAGE_TYPES[file.split(".").pop().toLowerCase()], "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" },
          });
        }
        if (api !== null) {
          const isAction = Object.hasOwn(handlers, api) || /^tickets\/[^/]+\/\w+$/.test(api);
          throw new HttpError(isAction ? 405 : 404, isAction ? "this action needs a POST" : "not found");
        }
        const file = STATIC[url.pathname];
        if (!file) throw new HttpError(404, "not found");
        return new Response(readFileSync(join(UI_DIR, file[0])), {
          headers: { "Content-Type": file[1], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        });
      } catch (e) {
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500) console.error(`ui: ${req.method} ${url.pathname} failed: ${e.stack ?? e}`);
        const headers = status === 405 ? { Allow: api405(url.pathname) } : {};
        return new Response(JSON.stringify({ ok: false, error: e.message }), {
          status,
          headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
        });
      }
    },
  };
  const server = onFreePort(Number(opts.port) || cfg.ui?.port || 4400, (port) => Bun.serve({ ...serverOptions, port }), { exact: !!Number(opts.port) });
  // no request is handled before this function yields, so none sees these empty
  for (const h of ["localhost", "127.0.0.1", ...(lan ? lanHosts() : [])]) {
    hosts.add(`${h}:${server.port}`);
    origins.add(`http://${h}:${server.port}`);
  }
  ctx.host = `localhost:${server.port}`;
  refresh();
  const pidFile = flag("ui.pid");
  writeFileSync(pidFile, `${process.pid} ${server.port}${opts.forRun ? " run" : ""}`);
  process.on("exit", () => {
    if (uiProcess()?.pid === process.pid) rmSync(pidFile, { force: true });
  });
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(0));
  console.log(`factory dashboard → http://localhost:${server.port}  (${lan ? "and your LAN" : "this machine only"}; Ctrl-C to close)`);
  if (lan) for (const u of phoneUrls(server.port)) console.log(`  on your phone → ${u}`);
  return server;
}

// ---------------------------------------------------------------- LAN mode

/** This machine's IPv4 addresses on its networks, plus its mDNS name. */
function lanHosts() {
  const ips = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i.address);
  return [...ips, `${osHostname().toLowerCase()}.local`];
}

/** The links that sign a phone in: one per LAN address. */
export function phoneUrls(port) {
  const token = uiToken();
  return lanHosts()
    .filter((h) => /^\d/.test(h))
    .map((h) => `http://${h}:${port}/?t=${token}`);
}

/** The LAN token, made on first use: 12 letters from a 31-letter alphabet (~59 bits), short enough to type. */
function uiToken() {
  const file = flag("ui-token");
  const have = readText(file)?.trim();
  if (have) return have;
  const abc = "abcdefghjkmnpqrstuvwxyz23456789";
  const t = [...randomBytes(12)].map((b) => abc[b % abc.length]).join("");
  writeFileSync(file, t);
  return t;
}

function sameToken(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function cookie(req, name) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

const isLoopback = (ip) => !!ip && (ip === "::1" || ip.startsWith("127.") || ip.startsWith("::ffff:127."));

/** The dashboard process recorded in state/ui.pid, if it is still alive. */
function uiProcess() {
  const [pid, port, by] = (readText(flag("ui.pid")) ?? "").trim().split(" ");
  return alive(Number(pid)) ? { pid: Number(pid), port: Number(port), byRun: by === "run" } : null;
}

/**
 * When the factory's own server code last changed. A dashboard keeps the code it started with, so
 * `ensureUi` compares this with what the running one reports and replaces an outdated one.
 */
function codeStamp() {
  const lib = import.meta.dir;
  const files = [join(lib, "..", "cli.js"), ...readdirSync(lib).map((f) => join(lib, f)), join(repoRoot(), "factory.config.js")];
  return Math.max(...files.filter((f) => existsSync(f)).map((f) => statSync(f).mtimeMs));
}

/** Is a factory dashboard answering on this port? Returns its state when it is. */
async function answering(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/state`, {
      headers: { Host: `localhost:${port}` },
      signal: AbortSignal.timeout(800),
    });
    const state = res.ok ? await res.json() : null;
    return state && "loop" in state ? state : false;
  } catch {
    return false;
  }
}

/**
 * This project's dashboard, if it is up: `{ port, state }`. Found through state/ui.pid, never by asking
 * the configured port, where another project's dashboard may be answering.
 */
async function ownDashboard() {
  const ui = uiProcess();
  const state = ui && (await answering(ui.port));
  // a stale ui.pid can name a reused pid and a port that is now another project's (older versions send no pid)
  return state && (state.pid ?? ui.pid) === ui.pid ? { port: ui.port, state } : null;
}

/**
 * Make sure this project's dashboard is up: if it isn't, start `bun foundary ui` as its own
 * process, so the page outlives a loop stopped from it (you can start a cycle again there). Ctrl-C on
 * `run` closes it: see `stopRunUi`.
 * Returns `{ url, started }`, or `{ error }` when it could not be started; never throws.
 */
export async function ensureUi(cfg) {
  const lan = !!cfg.ui?.lan;
  const at = (port, started) => ({ url: `http://localhost:${port}`, phones: lan ? phoneUrls(port) : [], started });
  try {
    const running = await ownDashboard();
    if (running && running.state.code === codeStamp() && !!running.state.lan === lan) return at(running.port, false);
    if (running) {
      // it predates a change to the factory, so its routes are old: replace it
      stopUi();
      for (let i = 0; i < 25 && (await answering(running.port)); i++) await Bun.sleep(200);
    }
    const out = Bun.file(flag("ui.log"));
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "cli.js"), "ui", ...(lan ? ["--lan"] : []), "--for-run"], {
      windowsHide: true,
      cwd: repoRoot(),
      stdin: "ignore",
      stdout: out,
      stderr: out,
      detached: true,
    });
    child.unref();
    for (let i = 0; i < 25; i++) {
      await Bun.sleep(200);
      const ui = await ownDashboard();
      if (ui) return at(ui.port, true);
      if (child.exitCode !== null) break;
    }
    const why = (readText(flag("ui.log")) ?? "").trim().split("\n").pop();
    return { error: `the dashboard did not start${why ? `: ${why}` : ""}` };
  } catch (e) {
    return { error: `the dashboard did not start: ${e.message}` };
  }
}

/** `bun foundary ui --stop`: close the dashboard that `run` (or an earlier `ui`) left running. */
export function stopUi() {
  const ui = uiProcess();
  if (ui) process.kill(ui.pid);
  rmSync(flag("ui.pid"), { force: true });
  return ui;
}

/** On Ctrl-C of `bun foundary run`: close the dashboard if a run started it (not one from `bun foundary ui`). */
export function stopRunUi() {
  const ui = uiProcess();
  if (!ui?.byRun) return null;
  try {
    return stopUi();
  } catch {
    return null;
  }
}

const api405 = (pathname) => (/^\/api\/(state|events|ticket\/|chat\/|shots\/|images\/)/.test(pathname) ? "GET" : "POST");

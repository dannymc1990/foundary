// bun foundary ui — the page. No build step: plain script, one render function per screen.
// State arrives over server-sent events (/api/events); every change is a POST to /api/….
(() => {
  const $app = document.getElementById("app");
  const $modal = document.getElementById("modal");
  const $toasts = document.getElementById("toasts");

  const S = {
    state: null,
    online: false,
    steps: new Map(), // run id → live steps
    route: { page: "live" },
    detail: null, // full data of the ticket page
    chat: null, // the open scribe chat, in full
    drafts: {},
    modal: null,
    drag: null,
    over: null,
    hover: null, // backlog row under the pointer: the command menu acts on it
    renderQueued: false,
    busy: new Map(), // action key → true while it runs, "settled" until the page shows its result
    sent: 0, // changes the server has accepted
    ui: { search: { q: "", sel: 0 }, setq: "", backlogTab: "order", liveTab: "agents", boardMore: {}, roadmapAll: false, files: {}, notesOpen: false, startMode: "discovery", afterAccept: {}, picked: {}, impDismissed: false, usageBy: "cost", usageTable: false,
      graph: { x: 0, y: 0, k: 1, fitted: false }, graphOpt: { dep: true, parent: true, mention: true, unlinked: false, dropped: false, done: false } },
    pan: null, // graph drag in progress: { sx, sy, x, y, moved }
  };

  // ------------------------------------------------------------------ helpers

  const esc = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (n) => `$${(Number(n) || 0).toFixed(2)}`;
  const short = (s, n = 40) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const mod = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl";

  function ago(t) {
    const s = Math.max(0, (Date.now() - Date.parse(t)) / 1000);
    if (s < 60) return "now";
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    return `${Math.floor(s / 86400)}d`;
  }
  function dur(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
    return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  }
  /** A ticket's moment as a timestamp ("14:32", or "Dec 10, 14:32" before today); the full date and age on hover. */
  const when = (t, label = "Updated") =>
    t ? `<time class="ts" datetime="${esc(t)}" title="${esc(label)} ${esc(new Date(t).toLocaleString())} · ${ago(t)} ago">${stamp(t)}</time>` : "";
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour12: false });
  function stamp(t) {
    const d = new Date(t);
    const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
    return d.toDateString() === new Date().toDateString()
      ? time
      : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
  }

  const STATUS = {
    open: ["Open", "#A1A1AA", ""],
    triage: ["Triage", "#E0A44C", "dash"],
    claimed: ["Claimed", "#E5C04B", "pie", 50],
    review: ["Review", "#A78BFA", "pie", 75],
    verify: ["Verify", "#6B9EF7", "pie", 90],
    done: ["Done", "#4CC38A", "full"],
    blocked: ["Blocked", "#F0A25A", ""],
    failed: ["Failed", "#F07A5A", "full"],
    split: ["Split", "#52525B", "dash"],
    dropped: ["Dropped", "#52525B", ""],
  };
  const PRIO = ["None", "Low", "Medium", "High"];
  const KINDS = ["feature", "bug", "ux", "health", "garden", "docs", "chore"];

  function mark(status, on, cls = "") {
    const [, c, shape, p] = STATUS[status] ?? STATUS.open;
    return `<span class="st ${shape} ${cls}" style="--c:${c}${p ? `;--p:${p}%` : ""}${on ? `;--on:${on}` : ""}"></span>`;
  }
  const bars = (p) => `<span class="bars" aria-hidden="true"><i class="${p >= 1 ? "on" : ""}"></i><i class="${p >= 2 ? "on" : ""}"></i><i class="${p >= 3 ? "on" : ""}"></i></span>`;
  const svg = (d, fill) =>
    `<svg width="14" height="14" viewBox="0 0 24 24" fill="${fill ? "currentColor" : "none"}" ${fill ? "" : 'stroke="currentColor" stroke-width="2"'} aria-hidden="true">${d}</svg>`;
  const ICON = {
    search: svg('<circle cx="11" cy="11" r="6"/><path d="M20 20l-4-4"/>'),
    top: svg('<path d="M5 4h14M12 20V9M7 13l5-5 5 5"/>'),
    note: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/>'),
    x: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    chat: svg('<path d="M4 5h16v11H9l-5 4z"/>'),
    bulb: svg('<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2V16h5v-.1c0-.8.4-1.5 1-2A6 6 0 0 0 12 3z"/>'),
    gear: svg('<circle cx="12" cy="12" r="3"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4"/>'),
    grip: svg('<circle cx="9" cy="6" r="2"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="9" cy="18" r="2"/><circle cx="15" cy="18" r="2"/>', true),
  };

  const tickets = () => S.state?.tickets ?? [];
  const byId = (id) => tickets().find((t) => t.id === id);
  const withStatus = (s) => tickets().filter((t) => t.status === s);
  const titleOf = (id) => byId(id)?.title;
  const activeRuns = () => (S.state?.runs ?? []).filter((r) => r.active);
  const link = (id) => `#/ticket/${id}`;
  const graphLink = (id) => `#/graph/${id}`;
  // the harness category a ticket's work runs on (coding / visual / qa), with its provider on hover
  function hchip(t) {
    const h = t?.harness ? t : byId(t?.id);
    if (!h?.harness) return "";
    return `<span class="chip harness h-${esc(h.harness)}" title="Runs on the ${esc(h.harness)} harness${h.harnessProvider ? ` (${esc(h.harnessProvider)})` : ""}">${esc(h.harness)}</span>`;
  }
  const idchip = (t) => `<span class="chip mono id">${esc(t.id)}</span>`;
  /**
   * Escaped text in which every ticket id it mentions reads as the ticket's title, in orange, then the
   * id in brackets. `linked: false` where the text already sits inside a link.
   */
  function refs(text, linked = true) {
    return esc(text).replace(/t-[a-z0-9]+/g, (id) => {
      const t = byId(id);
      if (!t) return id;
      const name = esc(short(t.title, 56));
      return `${linked ? `<a class="tref" href="${link(id)}">${name}</a>` : `<span class="tref">${name}</span>`} <span class="tid">(${id})</span>`;
    });
  }

  function toast(message, opts = {}) {
    const el = document.createElement("div");
    el.className = `toast${opts.error ? " err" : ""}`;
    el.innerHTML = `<span>${esc(message)}</span>`;
    if (opts.action) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = opts.action.label;
      b.onclick = () => {
        opts.action.run();
        el.remove();
      };
      el.append(b);
    }
    $toasts.append(el);
    setTimeout(() => el.remove(), opts.error ? 9000 : 5000);
  }

  /** Every change goes through here: a same-origin JSON POST. */
  async function post(path, body = {}) {
    try {
      const res = await fetch(`/api/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) throw new Error(data.error ?? `request failed (${res.status})`);
      S.sent++;
      return data;
    } catch (e) {
      toast(e.message, { error: true });
      return null;
    }
  }

  // ------------------------------------------------------------------ busy buttons
  // A button that started a change spins and stays disabled until the change has been answered and the
  // page has been redrawn with its result, so a second click can't send it twice.

  const busyKey = (el) => {
    const f = el.type === "submit" ? el.closest("form[data-submit]") : null;
    if (f) return `submit:${f.dataset.submit}:${f.dataset.id ?? ""}`;
    return el.dataset.act ? `${el.dataset.act}:${el.dataset.id ?? el.dataset.v ?? ""}` : null;
  };
  function paintBusy() {
    for (const el of document.querySelectorAll("button[data-act], form[data-submit] button[type=submit]")) {
      const on = S.busy.has(busyKey(el));
      if (on && !el.classList.contains("busy")) {
        el.dataset.wasOff = el.disabled ? "1" : "";
        el.disabled = true;
        el.classList.add("busy");
        el.setAttribute("aria-busy", "true");
      } else if (!on && el.classList.contains("busy") && "wasOff" in el.dataset) {
        el.disabled = el.dataset.wasOff === "1";
        delete el.dataset.wasOff;
        el.classList.remove("busy");
        el.removeAttribute("aria-busy");
      }
    }
  }
  function track(key, work) {
    if (!key || !(work instanceof Promise)) return;
    const sent = S.sent;
    const free = () => {
      S.busy.delete(key);
      paintBusy();
    };
    S.busy.set(key, true);
    paintBusy();
    work.finally(() => {
      if (S.sent === sent) return free(); // nothing was sent (or it was refused): ready to try again
      S.busy.set(key, "settled"); // the next state from the server frees it
      setTimeout(() => S.busy.get(key) === "settled" && free(), 2000);
    });
  }

  // ------------------------------------------------------------------ live stream

  function connect() {
    const es = new EventSource("/api/events");
    es.addEventListener("state", (e) => {
      const prev = S.state;
      S.state = JSON.parse(e.data);
      S.online = true;
      reportOps(prev?.ops ?? {}, S.state.ops ?? {});
      for (const [k, v] of S.busy) if (v === "settled") S.busy.delete(k);
      const live = new Set(S.state.runs.map((r) => r.id));
      for (const id of S.steps.keys()) if (!live.has(id)) S.steps.delete(id);
      if (S.route.page === "ticket") {
        const before = prev?.tickets.find((t) => t.id === S.route.id)?.updatedAt;
        const runsBefore = (prev?.runs ?? []).filter((r) => r.ticket === S.route.id && r.active).length;
        const runsNow = S.state.runs.filter((r) => r.ticket === S.route.id && r.active).length;
        if (byId(S.route.id)?.updatedAt !== before || runsBefore !== runsNow) loadDetail(S.route.id);
      }
      if (S.route.page === "scribe" && S.route.id) {
        const at = (st) => st?.chats?.find((c) => c.id === S.route.id);
        if (at(S.state)?.updatedAt !== at(prev)?.updatedAt || at(S.state)?.pending !== at(prev)?.pending) loadChat(S.route.id);
      }
      if (!prev) route();
      else render();
    });
    es.addEventListener("steps", (e) => {
      const d = JSON.parse(e.data);
      const have = d.reset ? [] : (S.steps.get(d.id) ?? []);
      const last = have.at(-1)?.n ?? -1;
      have.push(...d.steps.filter((s) => s.n > last));
      if (have.length > 400) have.splice(0, have.length - 400);
      S.steps.set(d.id, have);
      paintSteps(d.id);
    });
    es.onerror = () => {
      if (!S.online) return;
      S.online = false;
      render();
    };
  }

  function reportOps(before, now) {
    for (const [key, o] of Object.entries(now)) {
      if (o.state === "running" || before[key]?.state === o.state) continue;
      const what = key.startsWith("accept:") ? `“${short(titleOf(key.slice(7)) ?? key.slice(7))}”` : key === "discover" ? "Discover" : "Setup";
      toast(`${what}: ${o.message ?? o.state}`, { error: o.state === "error" });
      // merged from its ticket page: move on to the next ticket waiting for review, if you are still there
      const id = key.startsWith("accept:") ? key.slice(7) : null;
      const queue = id && S.ui.afterAccept[id];
      if (!queue) continue;
      delete S.ui.afterAccept[id];
      if (o.state !== "done" || S.route.page !== "ticket" || S.route.id !== id) continue;
      const next = queue.find((n) => byId(n)?.status === "review");
      go(next ? link(next) : "#/review");
    }
  }

  async function loadDetail(id) {
    try {
      const res = await fetch(`/api/ticket/${encodeURIComponent(id)}`);
      const data = await res.json();
      if (S.route.page !== "ticket" || S.route.id !== id) return;
      S.detail = res.ok ? data : { error: data.error ?? "could not load the ticket" };
      for (const r of data.runs ?? []) if (!r.active || !S.steps.has(r.id)) S.steps.set(r.id, r.steps);
    } catch (e) {
      S.detail = { error: e.message };
    }
    render();
  }

  // ------------------------------------------------------------------ routing

  /** Nothing to show yet: no tickets, no roadmap file and discover not finished. Only then is the start page home. */
  const untouched = () => !tickets().length && S.state.discovery.state !== "done" && (!S.state.roadmap.file || !!S.state.roadmap.error);

  function route() {
    const [, page = "", id] = location.hash.split("/");
    const pages = ["live", "backlog", "triage", "review", "blocked", "board", "done", "graph", "roadmap", "reports", "improvements", "settings", "ticket", "start", "scribe"];
    const fallback = S.state && untouched() ? "start" : "live";
    S.route = { page: pages.includes(page) ? page : fallback, id };
    S.ui.notesOpen = false;
    // #/graph/<id>: show that ticket on the graph, centred and outlined
    if (S.route.page === "graph") {
      S.ui.graphFocus = id && byId(id) ? id : null;
      S.ui.graphPin = S.ui.graphFocus ? { from: null } : null; // hover-style highlight until the mouse moves
      S.ui.graph.fitted = false;
    }
    if (S.route.page === "scribe") {
      if (S.chat?.id !== id) S.chat = null;
      S.ui.chatStick = true;
      if (id) loadChat(id);
    }
    if (S.route.page === "ticket") {
      if (S.detail?.ticket?.id !== id) S.detail = null;
      S.ui.files = {};
      loadDetail(id);
    }
    render();
    window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", route);

  // ------------------------------------------------------------------ shell

  function sidebar() {
    const from = { review: "review", failed: "review", blocked: "blocked", verify: "review", done: "done" }[S.detail?.ticket?.status];
    const active = { ticket: from ?? "backlog" }[S.route.page] ?? S.route.page;
    const needs = withStatus("review").length + withStatus("failed").length;
    const items = [
      ["live", "Live", activeRuns().length || "", `<span class="st full sm" style="--c:#4CC38A"></span>`],
      ["backlog", "Backlog", withStatus("open").length || "", `<span class="st sm" style="--c:#A1A1AA"></span>`],
      ["triage", "Triage", withStatus("triage").length || "", `<span class="st dash sm" style="--c:#E0A44C"></span>`],
      ["review", "Review", needs || "", `<span class="st full sm" style="--c:#A78BFA"></span>`],
      ["blocked", "Blocked", withStatus("blocked").length || "", `<span class="st full sm" style="--c:#F0A25A"></span>`],
      ["board", "Board", "", `<span class="sq"></span>`],
      ["done", "Done", withStatus("done").length || "", `<span class="st full sm" style="--c:#4CC38A"></span>`],
      ["graph", "Graph", "", `<span class="sq"></span>`],
      ["roadmap", "Roadmap", "", `<span class="sq"></span>`],
      ["reports", "Reports", "", `<span class="sq"></span>`],
      ["improvements", "Improvements", unreadImprovements().length ? `<span class="tag-new" title="Suggestions you haven't opened yet">${unreadImprovements().length} new</span>` : "", ICON.bulb],
      ["scribe", "Scribe", (S.state.chats ?? []).filter((c) => c.pending).length || "", ICON.chat],
    ];
    const on = (id) => (id === active ? ` class="on" aria-current="page"` : "");
    return `<nav class="side" aria-label="Factory">
      ${brand()}
      <div class="side-search">
        <label class="search">${ICON.search}<span class="sr">Search tickets</span><input type="search" id="side-q" autocomplete="off" spellcheck="false" placeholder="Search tickets" value="${esc(S.ui.search.q)}"><span class="kbd grow">/</span></label>
        ${searchResults()}
      </div>
      <button type="button" class="btn primary side-new" data-act="new">+ New ticket <span class="k">C</span></button>
      <div class="nav">${items
        .map(
          ([id, label, n, m]) =>
            `<a href="#/${id}" class="${id === active ? "on" : ""}"${id === active ? ' aria-current="page"' : ""}><span class="mark">${m}</span>${label}<span class="n">${n}</span></a>`,
        )
        .join("")}</div>
      <div class="nav foot"><a href="#/settings"${on("settings")}><span class="mark">${ICON.gear}</span>Settings</a></div>
    </nav>`;
  }

  /** The repo's own checkout. Off main, merges can't fast-forward, so it shows in amber with the ticket it belongs to. */
  function branchNote(st) {
    const b = st.cfg.currentBranch;
    if (!b) return "";
    if (b === st.cfg.mainBranch) return `<span><span class="muted">Branch</span> <span class="mono">${esc(b)}</span></span>`;
    const t = st.tickets.find((x) => x.branch === b);
    const name = t ? `<a href="${link(t.id)}" class="mono" style="color:inherit">${esc(b)}</a>` : `<span class="mono">${esc(b)}</span>`;
    return `<span title="Not on ${esc(st.cfg.mainBranch)}: merges wait until you switch back"><span class="muted">Branch</span> <span class="warn">${name}</span></span>`;
  }

  /** 1234 → "1.2k", 3456789 → "3.5M". */
  const compact = (n) => {
    const v = Number(n) || 0;
    if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
    return String(v);
  };

  /** Lifetime spend and tokens across every agent run the factory has logged. */
  function lifetimeNote(L) {
    if (!L) return "";
    const tip = [
      `${L.runs} agent runs`,
      `input ${L.input.toLocaleString()}`,
      `output ${L.output.toLocaleString()}`,
      `cache read ${L.cacheRead.toLocaleString()}`,
      `cache write ${L.cacheWrite.toLocaleString()}`,
      ...Object.values(L.byHarness ?? {}).map(
        (h) => `${h.provider} ${h.category}: ${money(h.usd)}${h.estimated ? " (estimated from tokens)" : ""}, ${h.runs} runs`,
      ),
    ].join(" · ");
    return `<span title="${esc(`Whole project, all time: ${tip}`)}"><span class="muted">Lifetime</span> <b style="font-weight:500">${money(L.usd)}</b> <span class="muted">·</span> ${compact(L.tokens)} <span class="muted">tokens</span></span>`;
  }

  function loopbar() {
    const st = S.state;
    const L = st.loop;
    const H = st.hold;
    const stalePause = L.state === "stopped" && L.paused;
    const label = stalePause ? "Paused" : { running: "Running", waiting: "Waiting on you", paused: "Paused", stopping: "Stopping", stopped: "Not running" }[L.state];
    const busy = withStatus("claimed").length;
    const sub = !S.online
      ? "dashboard offline"
      : stalePause
        ? "not running · resume before starting"
        : { running: `pid ${L.pid}`, waiting: busy ? `finishing ${busy} · then idle` : "no new work", paused: "no new work", stopping: `finishing ${busy} ticket${busy === 1 ? "" : "s"}`, stopped: "" }[L.state];
    const cap = st.cfg.dailyUsd;
    const pct = cap ? Math.min(100, (st.spend / cap) * 100) : 0;
    const snap = st.snapshot;
    const sensing = activeRuns().some((r) => r.role === "sensor");
    let sense = "—";
    if (sensing) sense = "now";
    else if (!st.cfg.snapshotAuto) sense = "manual";
    else if (L.state === "waiting") sense = "held";
    else if (L.state === "running" && st.loopState.lastSnapshotAt) {
      const left = Date.parse(st.loopState.lastSnapshotAt) + st.cfg.everyMinutes * 60000 - Date.now();
      sense = left <= 0 ? (st.nothingToSense ? "after next change" : "due") : `in ${dur(left).replace(/ \d+s$/, "")}`;
    } else if (L.state === "running") sense = "due";
    const left = Math.max(0, st.cfg.everyCompleted - (st.loopState.completedSinceMonitor ?? 0));
    const monitoring = L.monitor || activeRuns().some((r) => r.agent === "monitor");
    const monitorNote = monitoring ? "now" : !left ? "due" : st.cfg.everyCompleted === 1 ? "after each merge" : `after ${left} more`;
    const off = L.state === "stopped";
    return `<section class="loopbar" aria-label="Loop status">
      <span class="pill ${stalePause ? "paused" : L.state}"><i></i>${label}<small>${esc(sub)}</small></span>
      <span class="spend"><span class="muted">Spend</span><b>${money(st.spend)}${cap ? ` <span class="muted" style="font-weight:400">/ $${cap}</span>` : ""}</b>
        ${cap ? `<span class="meter" aria-hidden="true"><i style="width:${pct}%${pct >= 100 ? ";background:var(--red)" : ""}"></i></span>` : ""}</span>
      ${lifetimeNote(st.lifetime)}
      <span class="sep"></span>
      <a href="#/settings" data-holdctx title="Tickets waiting for you (review, blocked, failed). At the limit the loop starts no new work. Right-click to change the limit."><span class="muted">Needs you</span> <span class="${H.holding ? "bad" : H.max && H.n >= H.max - 2 ? "warn" : ""}">${H.n}${H.max ? ` / ${H.max}` : ""}</span></a>
      ${branchNote(st)}
      <span><span class="muted">Snapshot</span> ${snap ? `<span data-ago="${snap.t}">${ago(snap.t)}</span> ago · <span class="${snap.failing.length ? "warn" : ""}" title="${esc(snap.failing.join(", "))}">${snap.failing.length} failing</span>` : "none yet"}</span>
      <span><span class="muted">Scribe</span> ${st.scribe ? `<span style="color:var(--amber)">busy <span data-since="${st.scribe.busySince}">${dur(Date.now() - Date.parse(st.scribe.busySince))}</span></span>` : "idle"}</span>
      <span><span class="muted">Sensing</span> ${sense}</span>
      <span><span class="muted">Monitor</span> ${monitorNote}</span>
      <span class="btns">
        <button type="button" class="btn${stalePause ? " primary" : ""}" data-act="${L.paused ? "resume" : "pause"}"${off && !L.paused ? " disabled" : ""}>${L.paused ? "Resume" : "Pause"}</button>
        <button type="button" class="btn" data-act="stop"${off || L.state === "stopping" ? " disabled" : ""}>Stop</button>
        <button type="button" class="btn${off && !L.paused ? " primary" : ""}" data-act="cycle"${off && !L.cycle && !L.paused ? "" : " disabled"} title="${L.paused ? "Resume the loop first" : "Only available when the loop isn’t running"}">${L.cycle ? "Cycle starting…" : "Run one cycle"}</button>
        <button type="button" class="btn" data-act="monitor"${monitoring ? " disabled" : ""} title="Review gate failures and repeated questions now, and update the context workers start with">${monitoring ? "Monitor running…" : "Run monitor"}</button>
        ${discoverButton(st)}
        ${launchButton(st.cfg)}
      </span>
    </section>${holdbar()}`;
  }

  /** Until discover has finished: starts it, or shows how far it got. Afterwards the command menu still has it. */
  function discoverButton({ discovering, discovery: d }) {
    if (d.state === "done" && !discovering) return "";
    const at = d.state === "partial" ? ` ${d.done}/${d.total}` : "";
    const title = d.next ? `Next step: ${d.next}` : "Not run yet: map this repo and fill the atlas and roadmap";
    return `<button type="button" class="btn" data-act="discover-open" title="${esc(title)}">${discovering ? "Discovering" : d.state === "partial" ? "Continue discover" : "Discover…"}${at}</button>`;
  }

  /** Opens ui.appUrl; disabled while nothing answers there. */
  function launchButton({ appUrl, appRunning }) {
    if (!appUrl) return "";
    const url = esc(appUrl);
    return appRunning
      ? `<a class="btn primary" href="${url}" target="_blank" rel="noopener" title="Open ${url} in a new tab (ui.appUrl in foundary.config.js)">Launch app ↗</a>`
      : `<button type="button" class="btn primary" disabled title="The app isn’t running: nothing answers at ${url}. Start it and this turns on by itself.">Launch app ↗</button>`;
  }

  /** Under the loop bar while too many tickets wait on the human: what is held and how to clear it. */
  function holdbar() {
    const H = S.state.hold;
    if (!H.holding) return "";
    const parts = [
      H.by.review && `<a href="#/review">${H.by.review} to review</a>`,
      H.by.blocked && `<a href="#/blocked">${H.by.blocked} blocked</a>`,
      H.by.failed && `<a href="#/review">${H.by.failed} failed</a>`,
    ].filter(Boolean);
    const L = S.state.loop.state;
    const what = L === "waiting" ? "The loop is waiting on you" : L === "stopped" ? "New work will be held when the loop runs" : "New work is held";
    return `<div class="holdbar" role="status"><b>${what}</b><span>${H.n} tickets need you (${parts.join(", ")}); the limit is ${H.max}. Running tickets finish, but no sensing, triage or new tickets start until fewer than ${H.max} are waiting. It carries on by itself.</span>
      <a class="btn sm" href="#/settings">Change the limit</a></div>`;
  }

  // ------------------------------------------------------------------ live

  const ROLE_TAB = (r) => (r.role === "sensor" ? "sensors" : r.role === "scribe" ? "scribe" : "agents");
  const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

  function stepLine(s) {
    const c = s.kind === "error" ? "#F07A5A" : s.kind === "text" ? "#4A4A52" : EDIT_TOOLS.includes(s.tool) ? "#6B9EF7" : ["Agent", "Task"].includes(s.tool) ? "#A78BFA" : "#A1A1AA";
    return `<li class="${s.sub ? "sub" : ""}"><span class="mono dim">${clock(s.t)}</span><span class="dot" style="--c:${c}"></span><span class="txt ell" title="${esc(s.text)}">${s.tool ? `<b>${esc(s.tool)}</b> ` : ""}${refs(s.text)}</span></li>`;
  }
  function stepsHtml(run, limit) {
    const steps = S.steps.get(run.id) ?? [];
    const head = run.resumed ? `<li><span class="mono dim">${clock(run.t)}</span><span class="dot" style="--c:#E0A44C"></span><span class="txt ell"><b>Retry</b> session resumed with the gate output</span></li>` : "";
    const shown = limit ? steps.slice(-limit) : steps;
    if (!shown.length && !head) return `<li><span></span><span class="dot" style="--c:#4A4A52"></span><span class="txt">Starting…</span></li>`;
    return (limit && steps.length >= limit ? "" : head) + shown.map(stepLine).join("");
  }
  /** New steps arrive often: repaint only that run's list. */
  function paintSteps(id) {
    const run = S.state?.runs.find((r) => r.id === id);
    if (!run) return;
    for (const el of document.querySelectorAll(`[data-steps="${CSS.escape(id)}"]`)) {
      const full = el.classList.contains("full");
      const stick = full && el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      el.innerHTML = stepsHtml(run, full ? 0 : 6);
      if (stick) el.scrollTop = el.scrollHeight;
    }
  }

  function runLabel(r) {
    const t = byId(r.ticket);
    if (t) return { id: t.id.slice(0, 10), title: t.title, kind: t.kind, href: link(t.id), t };
    const what = r.role === "sensor" ? "reading the latest snapshot" : r.agent === "monitor" ? "reviewing the report" : r.agent === "discover" ? "mapping the repo" : r.role === "scribe" ? "answering a question" : (r.ticket ?? "");
    return { id: r.agent, title: what, kind: r.agent, href: "#/live" };
  }

  function activity(e) {
    const T = (id) => id ?? ""; // refs() turns it into the title when the text is drawn
    const C = { green: "#4CC38A", red: "#F07A5A", blue: "#6B9EF7", grey: "#A1A1AA", violet: "#A78BFA", amber: "#E0A44C", orange: "#F0A25A" };
    switch (e.type) {
      case "agent_run":
        return e.ok
          ? [C.grey, e.agent, `finished · ${money(e.costUsd)} · ${e.turns} turns${titleOf(e.ticket) ? ` · ${T(e.ticket)}` : ""}`]
          : [C.red, e.agent, `stopped (${e.error ?? "error"})${titleOf(e.ticket) ? ` · ${T(e.ticket)}` : ""}`];
      case "gate":
        return e.ok ? [C.green, "Gate", `passed on ${T(e.ticket)}`] : [C.red, "Gate", `failed ${(e.checks ?? []).join(", ")} on ${T(e.ticket)}`];
      case "merge":
        return [C.green, e.by === "human" ? "you" : "factory", `merged ${T(e.ticket)}`];
      case "ticket_created":
        return [C.amber, String(e.source ?? "").replace(/:.*$/, ""), `filed ${T(e.ticket)}`];
      case "ticket_rejected":
        return [C.grey, e.source, `proposal turned down: ${e.title ?? ""} (${e.reason ?? ""})`];
      case "verify":
        return e.survived ? [C.green, e.by, `verified ${T(e.ticket)}`] : [C.red, e.by, `found ${T(e.ticket)} did not hold up`];
      case "regression_caused":
        return [C.red, e.by, `traced a new problem to ${T(e.ticket)}`];
      case "ask":
        return [C.violet, "Scribe", `${e.hit ? "cache hit" : `answered${e.costUsd ? ` · ${money(e.costUsd)}` : ""}`} · “${short(e.question ?? "", 80)}”`];
      case "scribe_commit":
        return [C.violet, "Scribe", "updated the atlas"];
      case "snapshot":
        return [C.grey, "Snapshot", `${(e.commit ?? "").slice(0, 7)} · ${(e.failingSteps ?? []).length} failing`];
      case "human_reject":
        return [C.orange, "you", `rejected ${T(e.ticket)}: ${short(e.reason ?? "", 90)}`];
      case "roadmap_import":
        return [C.blue, "roadmap", `imported ${e.title ?? T(e.ticket)}`];
      default:
        return [C.grey, e.type, T(e.ticket)];
    }
  }

  function pageLive() {
    const st = S.state;
    const runs = activeRuns();
    const tab = S.ui.liveTab;
    const count = (k) => runs.filter((r) => ROLE_TAB(r) === k).length;
    const shown = runs.filter((r) => ROLE_TAB(r) === tab);
    const busy = withStatus("claimed").length;
    const idle = { running: "The loop is running; nothing is being worked on right now.", waiting: "The loop is holding: too many tickets need you, so no new work starts. Clear some on Review or Blocked.", paused: "The loop is paused: no new work starts.", stopping: "The loop is stopping.", stopped: st.loop.paused ? "The loop isn’t running and is still paused: press Resume, then start it." : "The loop isn’t running. Start it with “Run one cycle”, or `bun foundary run` in a terminal." }[st.loop.state];
    const feed = st.events.slice(-40).reverse();
    return `<div class="head"><h1>Live</h1><span class="muted">${busy} of ${st.cfg.workers} workers busy</span>
      <span class="right">${[["agents", "Agents"], ["sensors", "Sensors"], ["scribe", "Scribe"]]
        .map(([k, l]) => `<button type="button" class="seg${tab === k ? " on" : ""}" data-act="livetab" data-v="${k}">${l}${count(k) ? ` ${count(k)}` : ""}</button>`)
        .join("")}</span></div>
    <div class="split"><div class="col">
      <div class="band">${mark("claimed", "#141417")}Running <span class="n">${shown.length}</span></div>
      ${
        shown.length
          ? shown
              .map((r) => {
                const l = runLabel(r);
                const t = l.t;
                const attempt = t ? t.attempts + 1 : 0;
                return `<div class="agent"><a class="top" href="${l.href}">
                  <span class="mono muted">${esc(l.id)}</span>
                  <span class="name"><b class="ell">${esc(l.title)}</b><span class="chip">${esc(l.kind)}</span></span>
                  <span class="mono muted hide-s ell" style="max-width:220px">${esc(t?.area[0] ?? "")}${t && t.area.length > 1 ? ` +${t.area.length - 1}` : ""}</span>
                  <span class="${attempt > 1 ? "warn" : "muted"} hide-s" style="font-size:12px">${t ? `try ${attempt}/${st.cfg.maxAttempts}` : ""}</span>
                  <span class="mono mid" data-since="${r.t}">${dur(Date.now() - Date.parse(r.t))}</span>
                  <span class="mono cost" title="Finished runs on this ticket so far">${t?.cost ? money(t.cost) : "—"}</span>
                </a><ol class="steps" data-steps="${esc(r.id)}">${stepsHtml(r, 6)}</ol></div>`;
              })
              .join("")
          : `<p class="empty">${esc(tab === "agents" ? idle : `No ${tab === "sensors" ? "sensor" : "scribe"} is running.`)}</p>`
      }
    </div>
    <aside><div class="band">Activity</div>
      ${
        feed.length
          ? `<ol class="feed">${feed
              .map((e) => {
                const [c, who, text] = activity(e);
                const inner = `<span class="dot" style="--c:${c}"></span><span class="body"><b>${esc(who)}</b> ${refs(text)}</span><time data-ago="${e.t}">${ago(e.t)}</time>`;
                return `<li>${inner}</li>`;
              })
              .join("")}</ol>`
          : `<p class="empty">Nothing has happened yet.</p>`
      }
    </aside></div>`;
  }

  // ------------------------------------------------------------------ backlog

  function openRow(b, i, draggable) {
    const t = byId(b.id);
    if (!t) return "";
    const waitTitles = (b.waitingOn ?? []).map((id) => titleOf(id) ?? id);
    const hint = { next: "● Next", queued: "Queued", busy: `Area busy · ${short(b.busyWith ?? "", 22)}`, waiting: `Waiting on ${short(waitTitles[0] ?? "", 22)}${waitTitles.length > 1 ? ` +${waitTitles.length - 1}` : ""}`, exhausted: "Out of attempts" }[b.hint];
    const cls = `row open${draggable ? "" : " flat"}${S.over === t.id ? " over" : ""}${S.drag === t.id ? " drag" : ""}`;
    return `<li class="${cls}" data-id="${t.id}" data-ctx="${t.id}"${draggable ? ' draggable="true"' : ""}>
      ${draggable ? `<span class="grip" aria-hidden="true">${ICON.grip.replace(/14/g, "12")}</span>` : ""}
      <label class="prio" title="Priority: ${PRIO[t.priority]}">${bars(t.priority)}
        <select aria-label="Priority of ${esc(t.title)}" data-change="prio" data-id="${t.id}">${[3, 2, 1, 0].map((p) => `<option value="${p}"${p === t.priority ? " selected" : ""}>P${p} · ${PRIO[p]}</option>`).join("")}</select></label>
      <span class="mono dim">${i + 1}</span>
      ${mark("open")}
      <span class="title"><a class="ell" href="${link(t.id)}" title="${esc(t.title)}">${esc(t.title)}</a>${b.auto ? '<span class="tag-new" title="Not placed by hand yet: slotted by priority">new</span>' : ""}${hchip(t)}</span>
      <span class="chip" style="justify-self:start">${esc(t.kind)}</span>
      <span class="mono muted ell" title="${esc(t.area.join(", "))}">${esc(t.area[0] ?? "")}${t.area.length > 1 ? ` +${t.area.length - 1}` : ""}</span>
      ${when(t.createdAt, "Created")}
      <span class="hint ${b.hint} ell" title="${esc(b.hint === "waiting" ? `Not started until these are merged: ${waitTitles.join(", ")}` : (b.busyWith ?? ""))}">${esc(hint)}</span>
      <span class="acts">
        <button class="ibtn act" type="button" data-act="top" data-id="${t.id}" aria-label="Move to top" title="Move to top">${ICON.top}</button>
        <button class="ibtn act" type="button" data-act="note" data-id="${t.id}" aria-label="Add note" title="Add note">${ICON.note}</button>
        <button class="ibtn act" type="button" data-act="drop" data-id="${t.id}" aria-label="Drop ticket" title="Drop">${ICON.x}</button>
      </span></li>`;
  }

  function workerNote() {
    const st = S.state;
    const busy = withStatus("claimed").length;
    if (st.loop.state === "stopped" && st.loop.paused) return "The loop isn’t running and is paused · resume it, then start it";
    if (st.loop.state === "stopped") return "The loop isn’t running · “Next” starts when it does";
    if (st.loop.state === "paused") return "Paused · no new work starts";
    if (st.loop.state === "waiting") return `Waiting on you · ${st.hold.n} tickets need you · no new work starts`;
    if (st.loop.state === "waiting") return `Holding · ${st.hold.n} tickets need you · no new work starts`;
    if (st.loop.state === "stopping") return "Stopping · no new work starts";
    return busy >= st.cfg.workers ? `All ${st.cfg.workers} workers busy · “Next” starts when one frees` : `${busy} of ${st.cfg.workers} workers busy`;
  }

  function pageBacklog() {
    const st = S.state;
    const tab = S.ui.backlogTab;
    let list;
    if (!st.backlog.length) list = `<p class="empty">Nothing is waiting for a worker. Press C to add a ticket.</p>`;
    else if (tab === "order") list = `<ol class="rows" id="order">${st.backlog.map((b, i) => openRow(b, i, true)).join("")}</ol>`;
    else {
      const groups = new Map();
      st.backlog.forEach((b, i) => {
        const key = byId(b.id)?.area[0]?.replace(/\/?\*+.*$/, "") || "(no area)";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(openRow(b, i, false));
      });
      list = [...groups].map(([k, rows]) => `<div class="band" style="background:none"><span class="mono soft">${esc(k)}</span><span class="n">${rows.length}</span></div><ol class="rows">${rows.join("")}</ol>`).join("");
    }
    return `<div class="head"><h1>Backlog</h1>
      <span style="display:flex;gap:2px;margin-left:8px">
        <button type="button" class="seg${tab === "order" ? " on" : ""}" data-act="backlogtab" data-v="order">Dispatch order</button>
        <button type="button" class="seg${tab === "area" ? " on" : ""}" data-act="backlogtab" data-v="area">By area</button></span>
      <span class="right"><span class="muted" style="font-size:12px">Applies on the loop’s next dispatch</span></span></div>
    <div class="band">${mark("open", "#141417")}Open <span class="n">${st.backlog.length}</span><span class="note">${esc(workerNote())}</span></div>
    ${list}`;
  }

  function pageTriage() {
    const triage = withStatus("triage").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return `<div class="head"><h1>Triage</h1><span class="muted">Features waiting for the foreman to split them into tickets</span></div>
    <div class="band">${mark("triage", "#141417")}Triage <span class="n">${triage.length}</span></div>
    ${
      triage.length
        ? triage
            .map((t) => {
              const working = activeRuns().some((r) => r.ticket === t.id);
              return `<a href="${link(t.id)}" class="row simple">${mark("triage")}<span class="title"><span class="ell">${esc(t.title)}</span>${hchip(t)}</span><span class="muted" style="font-size:12px">${working ? "foreman is splitting it" : esc(t.source)}</span>${when(t.createdAt, "Created")}</a>`;
            })
            .join("")
        : `<p class="empty">No features are waiting to be split.</p>`
    }`;
  }

  // ------------------------------------------------------------------ review (what needs you)

  // the tickets a section's button acts on: the ones ticked in it, or all of them when none are
  function bulkTargets(status) {
    const ts = withStatus(status);
    const picked = ts.filter((t) => S.ui.picked[t.id]);
    return picked.length ? picked : ts;
  }

  // a section of tickets in one status, with checkboxes and one button for the ticked ones (or all)
  function reviewGroup(status, label, note) {
    const ts = withStatus(status).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (!ts.length) return "";
    // merged, waiting for a sensor to verify it: listed so it isn't missed, but there's nothing to bulk-act on
    if (status === "verify")
      return `<div class="band">${mark(status, "#141417")}${label} <span class="n">${ts.length} · ${note}</span></div>${ts
        .map((t) => `<div class="pickrow" data-ctx="${t.id}"><span class="pick"></span><a href="${link(t.id)}" class="row simple">${mark(status)}<span class="title"><span class="ell">${esc(t.title)}</span>${hchip(t)}${idchip(t)}</span><span class="muted ell" style="font-size:12px;max-width:420px">${refs(short(t.last?.note ?? "", 70), false)}</span>${when(t.updatedAt)}</a></div>`)
        .join("")}`;
    // one button per section: acts on the ticked rows, or on the whole section when none are ticked
    const nPicked = ts.filter((t) => S.ui.picked[t.id]).length;
    const targets = bulkTargets(status);
    const merging = targets.filter((t) => S.state.ops[`accept:${t.id}`]?.state === "running").length;
    const all =
      status === "review"
        ? `<button type="button" class="btn sm" style="margin-left:auto" data-act="bulk" data-v="review"${merging === targets.length ? " disabled" : ""}>${nPicked ? `Accept ${nPicked} selected` : "Accept all"}</button>`
        : `<button type="button" class="btn sm" style="margin-left:auto" data-act="bulk" data-v="${status}">${nPicked ? `Retry ${nPicked} selected` : "Retry all"}</button>`;
    const drop = `<button type="button" class="btn sm" data-act="dropbulk" data-v="${status}">${nPicked ? `Drop ${nPicked} selected` : "Drop all"}</button>`;
    const every = nPicked === ts.length;
    const head = `<label class="pick" title="${every ? "Clear selection" : "Select all"}"><input type="checkbox" data-act="pickall" data-v="${status}" aria-label="Select all ${label.toLowerCase()} tickets"${every ? " checked" : ""}></label>`;
    return `<div class="band">${head}${mark(status, "#141417")}${label} <span class="n">${ts.length} · ${note}${nPicked ? ` · ${nPicked} selected` : ""}</span>${all}${drop}</div>${ts
      .map((t) => {
        const on = !!S.ui.picked[t.id];
        return `<div class="pickrow${on ? " on" : ""}" data-ctx="${t.id}"><label class="pick"><input type="checkbox" data-act="pick" data-id="${t.id}" aria-label="Select ${esc(t.title)}"${on ? " checked" : ""}></label><a href="${link(t.id)}" class="row simple">${mark(status)}<span class="title"><span class="ell">${esc(t.title)}</span>${hchip(t)}${idchip(t)}</span><span class="muted ell" style="font-size:12px;max-width:420px">${S.state.ops[`accept:${t.id}`]?.state === "running" ? `<span class="spin"></span> merging…` : refs(short(t.last?.note ?? "", 70), false)}</span>${when(t.updatedAt)}</a></div>`;
      })
      .join("")}`;
  }

  function pageReview() {
    const body = reviewGroup("review", "Review", "finished on a branch, waiting for you") + reviewGroup("failed", "Failed", "out of attempts") + reviewGroup("verify", "Verify", "merged, waiting for the next snapshot to check it held up");
    return `<div class="head"><h1>Review</h1><span class="muted">What needs you · right-click a row for actions</span></div>${body || `<p class="empty">Nothing needs you right now.</p>`}`;
  }

  function pageBlocked() {
    const body = reviewGroup("blocked", "Blocked", "needs an answer");
    return `<div class="head"><h1>Blocked</h1><span class="muted">Waiting on an answer from you · open a ticket to answer, or right-click a row for actions</span></div>${body || `<p class="empty">Nothing is blocked.</p>`}`;
  }

  // ------------------------------------------------------------------ ticket

  function parsePatch(patch) {
    const files = [];
    for (const chunk of patch.split(/^diff --git /m).slice(1)) {
      const lines = chunk.split("\n");
      const m = lines[0].match(/ b\/(.*)$/);
      const start = lines.findIndex((l) => l.startsWith("@@"));
      files.push({ path: m ? m[1] : lines[0], lines: start < 0 ? [] : lines.slice(start) });
    }
    return files;
  }
  function patchLines(lines) {
    let n = 0;
    const out = [];
    for (const l of lines.slice(0, 500)) {
      if (l.startsWith("@@")) {
        n = Number(l.match(/\+(\d+)/)?.[1] ?? 1);
        out.push(`<div class="h"><span class="ln"></span>${esc(l)}</div>`);
      } else if (l.startsWith("+")) out.push(`<div class="a"><span class="ln">${n++}</span>${esc(l)}</div>`);
      else if (l.startsWith("-")) out.push(`<div class="d"><span class="ln"></span>${esc(l)}</div>`);
      else if (l.startsWith("\\")) continue;
      else out.push(`<div><span class="ln">${n++}</span>${esc(l)}</div>`);
    }
    if (lines.length > 500) out.push(`<div class="h"><span class="ln"></span>… ${lines.length - 500} more lines</div>`);
    return out.join("");
  }

  function timeline(t, d) {
    const C = { claimed: "#E5C04B", review: "#A78BFA", verify: "#6B9EF7", done: "#4CC38A", blocked: "#F0A25A", failed: "#F07A5A" };
    const items = t.history.map((h) => ({
      t: h.t,
      c: C[h.status] ?? "#8A8A93",
      who: /human/.test(h.note ?? "") || /^rejected/.test(h.note ?? "") ? "you" : "factory",
      text: `${h.note ?? "updated"}${/created by/.test(h.note ?? "") ? "" : ` · ${STATUS[h.status]?.[0] ?? h.status}`}`,
    }));
    for (const e of d.events) {
      if (["ticket_created", "merge", "human_reject", "verify"].includes(e.type)) continue; // already in the history
      const [c, who, text] = activity({ ...e, ticket: undefined });
      items.push({ t: e.t, c, who, text: e.type === "gate" ? (e.ok ? "passed" : `failed: ${(e.checks ?? []).join(", ")}`) : text.replace(/ · $/, "").replace(/ on $/, "") });
    }
    items.sort((a, b) => a.t.localeCompare(b.t));
    return items.map((a) => `<li><span class="dot lg" style="--c:${a.c}"></span><span class="body"><b>${esc(a.who)}</b> ${refs(a.text)}</span><time>${stamp(a.t)}</time></li>`).join("");
  }

  function family(t) {
    const parent = t.parent ? byId(t.parent) : t.status === "split" ? t : null;
    if (!parent) return "";
    const kids = tickets().filter((k) => k.parent === parent.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (!kids.length) return "";
    const n = (ss) => kids.filter((k) => ss.includes(k.status)).length;
    const seg = (count, c) => (count ? `<span style="width:${(count / kids.length) * 100}%;background:${c}"></span>` : "");
    const pos = (id) => {
      const i = S.state.backlog.findIndex((b) => b.id === id);
      return i >= 0 ? `#${i + 1} in queue` : "";
    };
    return `<section><h2>${t.parent ? "Parent feature" : "Split into"}</h2>
      ${t.parent ? `<a href="${link(parent.id)}" style="font-weight:500">${esc(parent.title)}</a>` : ""}
      <div class="muted" style="font-size:12px;margin-top:2px">${n(["done"])} of ${kids.length} done · from ${esc(parent.source)}</div>
      <div class="progress" role="img" aria-label="${n(["done"])} done, ${n(["review", "verify"])} merged or in review, ${n(["claimed"])} in progress">${seg(n(["done"]), "#4CC38A")}${seg(n(["review", "verify"]), "#A78BFA")}${seg(n(["claimed"]), "#E5C04B")}</div>
      <div class="kids">${kids.map((k) => `<a href="${link(k.id)}" class="${k.id === t.id ? "on" : ""}">${mark(k.status)}<span class="ell">${esc(k.title)}</span>${hchip(k)}<small>${pos(k.id)}</small></a>`).join("")}</div></section>`;
  }

  // ------------------------------------------------------------------ what went wrong (ticket page)
  // The latest failure, readable at a glance: a heading for what happened, the first point in bold, the
  // rest as bullets. Code references are left out: the diff below already shows the code.

  const PROBLEM = [
    [/^regressed:\s*/i, "Regressed after merging"],
    [/^rejected:\s*/i, "Rejected"],
    [/^foreman needs an answer:\s*/i, "Needs your answer"],
    [/^crashed:\s*/i, "Crashed"],
    [/^(merge conflict with \S+, not auto-resolved:?)\s*/i, "Merge conflict"],
    [/^(gate failed after rebase:?)\s*/i, "Gate failed after rebasing"],
    [/^(gate failed)\s*/i, "Gate failed"],
    [/^(could not create worktree:?)\s*/i, "Could not start"],
  ];

  /** Drop file:line references and code spans: "(forms.js:171)", "src/a/b.js:12", `s.grounded`. */
  function plain(text) {
    return String(text)
      .replace(/\s*\((?:[\w.\/-]+\.(?:m?js|ts|css|html|json)(?::\d+(?:-\d+)?)?(?:,\s*)?)+\)/g, "")
      .replace(/\b[\w.\/-]+\.(?:m?js|ts|css|html|json):\d+(?:-\d+)?\b/g, "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\s+([,.;:])/g, "$1")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  }

  /** Bullets from a note: its own "- " lines if it has them, else one per sentence. */
  function points(text) {
    const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    if (lines.some((l) => /^[-*•]\s/.test(l))) return lines.map((l) => l.replace(/^[-*•]\s+/, ""));
    return text
      .replace(/\s+/g, " ")
      .split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function problemHtml(t, shots) {
    const note = t.history.at(-1)?.note ?? "";
    const failing = ["blocked", "failed"].includes(t.status) || (t.status === "open" && PROBLEM.some(([re]) => re.test(note)));
    if (!failing || !note) return "";
    const hit = PROBLEM.find(([re]) => re.test(note));
    const title = t.status === "blocked" ? (hit?.[1] === "Needs your answer" ? "Needs your answer" : `Blocked${hit ? ` · ${hit[1]}` : ""}`) : t.status === "failed" ? `Failed after ${t.attempts} attempt${t.attempts === 1 ? "" : "s"}${hit ? ` · ${hit[1]}` : ""}` : hit[1];
    const rest = hit ? note.replace(hit[0], "") : note;
    const [first, ...more] = points(plain(rest));
    const btn = shots.length ? `<button type="button" class="btn sm" data-act="shots">View screenshots <span class="muted">${shots.length}</span></button>` : "";
    return `<div class="problem ${t.status === "blocked" ? "ask" : ""}" role="alert"><div class="ph"><span class="dot"></span><b>${esc(title)}</b><span class="grow"></span>${btn}</div>
      ${first ? `<p class="first">${refs(first)}</p>` : ""}${more.length ? `<ul>${more.map((p) => `<li>${refs(p)}</li>`).join("")}</ul>` : ""}</div>`;
  }

  /** The gallery: one screenshot at a time, arrows and numbered pages, ← → keys. */
  function shotsModalHtml(m) {
    const file = m.files[m.i];
    const label = m.names?.[m.i] || file.replace(/^\d{8}T\d{6}-\d+-?/, "").replace(/\.(png|jpe?g|gif|webp)$/i, "").replace(/-/g, " ") || "screenshot";
    const pages = m.files
      .map((_, i) => `<button type="button" class="pg${i === m.i ? " on" : ""}" data-act="shot-go" data-v="${i}" aria-label="Screenshot ${i + 1}"${i === m.i ? ' aria-current="true"' : ""}>${i + 1}</button>`)
      .join("");
    return `<div class="scrim gal" data-act="close-scrim"><section class="sheet gallery" aria-label="${m.base === "images" ? "Images" : "Screenshots"}" role="dialog" aria-modal="true">
      <div class="gal-head"><span class="mono dim">${esc(m.id)}</span><span class="ell">${esc(label)}</span><span class="muted">${m.i + 1} / ${m.files.length}</span>
        <button type="button" class="ibtn grow" data-act="close" aria-label="Close">${ICON.x}</button></div>
      <div class="gal-body"><button type="button" class="gal-arrow l" data-act="shot-prev" aria-label="Previous screenshot"${m.files.length < 2 ? " disabled" : ""}>‹</button>
        <img src="/api/${m.base ?? "shots"}/${encodeURIComponent(m.id)}/${encodeURIComponent(file)}" alt="${esc(label)}">
        <button type="button" class="gal-arrow r" data-act="shot-next" aria-label="Next screenshot"${m.files.length < 2 ? " disabled" : ""}>›</button></div>
      <div class="gal-foot"><button type="button" class="btn sm" data-act="shot-prev"${m.files.length < 2 ? " disabled" : ""}>‹ Prev</button><span class="pages">${pages}</span><button type="button" class="btn sm" data-act="shot-next"${m.files.length < 2 ? " disabled" : ""}>Next ›</button></div>
    </section></div>`;
  }

  /** What the page already knows about a ticket, shown while its notes, diff and history load. */
  function ticketPreview(t) {
    return `<div class="head"><a class="crumb" href="#/backlog">Backlog</a><span class="crumb-sep">›</span><span class="mono mid">${esc(t.id)}</span></div>
    <div class="split"><article class="article"><div><h1>${esc(t.title)}</h1></div><p class="muted" role="status"><span class="spin"></span> Loading details…</p></article>
    <aside class="aside"><dl>
      <dt>Status</dt><dd>${mark(t.status)}${STATUS[t.status]?.[0] ?? t.status}</dd>
      <dt>Priority</dt><dd>${bars(t.priority)}${PRIO[t.priority]}</dd>
      <dt>Kind</dt><dd>${esc(t.kind)}</dd>
      <dt>Source</dt><dd>${esc(t.source)}</dd>
      <dt>Created</dt><dd>${when(t.createdAt, "Created")}</dd>
      <dt>Updated</dt><dd>${when(t.updatedAt)}</dd>
      <dt>Area</dt><dd class="stack">${t.area.length ? t.area.map(esc).join("<br>") : '<span class="muted">not set</span>'}</dd>
      ${t.branch ? `<dt>Branch</dt><dd class="stack">${esc(t.branch)}</dd>` : ""}
      <dt>Cost</dt><dd style="font-weight:500">${money(t.cost)}</dd>
    </dl></aside></div>`;
  }

  function pageTicket() {
    const d = S.detail;
    const slim = byId(S.route.id);
    if (!d) return slim ? ticketPreview(slim) : `<div class="head"><span class="crumb">Ticket</span></div><p class="empty">Loading…</p>`;
    if (d.error || !slim) return `<div class="head"><a class="crumb" href="#/backlog">Backlog</a></div><p class="empty">${esc(d.error ?? "This ticket no longer exists.")}</p>`;
    const t = { ...d.ticket, ...{ status: slim.status, priority: slim.priority, attempts: slim.attempts } };
    const st = S.state;
    const op = st.ops[`accept:${t.id}`];
    const merging = op?.state === "running";
    const back = { review: ["Review", "#/review"], blocked: ["Blocked", "#/blocked"], failed: ["Review", "#/review"], verify: ["Review", "#/review"], done: ["Done", "#/done"], triage: ["Triage", "#/triage"], open: ["Backlog", "#/backlog"] }[t.status] ?? ["Board", "#/board"];

    const actions = [];
    if (["open", "triage", "blocked", "failed", "review"].includes(t.status)) actions.push(`<button type="button" class="btn sm" data-act="drop" data-id="${t.id}">Drop</button>`);
    if (t.status === "review") {
      // checked out in the repo itself: accept and reject both need it back on main first
      const out = !!t.branch && st.cfg.currentBranch === t.branch;
      const held = out ? ` disabled title="${esc(t.branch)} is checked out: switch back to ${esc(st.cfg.mainBranch)} first"` : "";
      if (t.branch)
        actions.push(
          out
            ? `<button type="button" class="btn sm" data-act="checkout" data-id="${t.id}" data-v="back" title="Check out ${esc(st.cfg.mainBranch)} again">Back to ${esc(st.cfg.mainBranch)}</button>`
            : `<button type="button" class="btn sm" data-act="checkout" data-id="${t.id}"${merging ? " disabled" : ""} title="Switch the repo from ${esc(st.cfg.currentBranch)} to ${esc(t.branch)} to try it out (only if the working tree is clean)">Check out</button>`,
        );
      actions.push(`<button type="button" class="btn sm" data-act="focus-reject"${merging ? " disabled" : held}>Reject</button>`);
      actions.push(`<button type="button" class="btn sm primary${merging ? " busy" : ""}" data-act="accept" data-id="${t.id}"${merging ? ' disabled aria-busy="true"' : held}>${merging ? "Merging…" : "Accept and merge"}</button>`);
    }
    // screenshots without a failure callout to carry the button (e.g. a ticket under review)
    if (d.shots?.length && !problemHtml(t, d.shots)) actions.unshift(`<button type="button" class="btn sm" data-act="shots">View screenshots <span class="muted">${d.shots.length}</span></button>`);
    if (t.status === "open") actions.push(`<button type="button" class="btn sm" data-act="top" data-id="${t.id}">Move to top</button>`);
    actions.unshift(`<a class="btn sm" href="${graphLink(t.id)}">Open in graph</a>`);
    // merged work can't be reopened (it's on ${main}); a problem found later becomes a follow-up ticket linked to it
    if (["verify", "done"].includes(t.status)) actions.push(`<button type="button" class="btn sm primary" data-act="followup" data-id="${t.id}" title="This is merged, so it can't be reopened: file a new ticket that links back to it">Create follow-up</button>`);
    if (["blocked", "failed", "dropped"].includes(t.status)) actions.push(`<button type="button" class="btn sm primary" data-act="retry" data-id="${t.id}">${t.status === "dropped" ? "Reopen" : "Retry"}</button>`);

    const [body, ...sums] = (t.notes ?? "").split(/\n*Worker summary: /);
    const summary = sums.at(-1);
    const long = body.length > 700 && !S.ui.notesOpen;
    const passed = ["review", "verify", "done"].includes(t.status);

    let changes = "";
    if (d.diff) {
      const parsed = parsePatch(d.diff.patch);
      const add = d.diff.files.reduce((s, f) => s + f.add, 0);
      const del = d.diff.files.reduce((s, f) => s + f.del, 0);
      changes = `<section><div class="sec-head"><h2>Changes</h2><span class="mono dim">${esc(d.diff.ref)}</span><span class="mono grow"><span class="ok">+${add}</span> <span class="bad">−${del}</span></span></div>
        <div class="diff">${d.diff.files
          .map((f, i) => {
            const on = S.ui.files[f.path] ?? i === 0;
            const p = parsed.find((x) => x.path === f.path);
            return `<button type="button" class="file${on ? " on" : ""}" data-act="file" data-v="${esc(f.path)}" aria-expanded="${on}"><span class="ell">${esc(f.path)}</span><span class="muted">+${f.add}${f.del ? ` −${f.del}` : ""}</span></button>${on && p ? `<pre>${patchLines(p.lines)}</pre>` : ""}`;
          })
          .join("")}</div>${d.diff.truncated ? `<p class="muted" style="font-size:12px;margin-top:6px">The diff is long: later files are cut here. See it in full with git diff ${esc(d.diff.ref)}.</p>` : ""}</section>`;
    }

    const runs = st.runs.filter((r) => r.ticket === t.id);
    const run = runs.find((r) => r.active) ?? runs.at(-1);
    const log =
      run && (run.active || (S.steps.get(run.id) ?? []).length)
        ? `<section><div class="sec-head"><h2>Agent log</h2><span class="muted" style="font-size:12px">${esc(run.agent)} · ${run.active ? `running <span data-since="${run.t}">${dur(Date.now() - Date.parse(run.t))}</span>` : `${run.end?.ok ? "finished" : "stopped"} ${stamp(run.end?.t ?? run.t)}`}</span></div>
            <ol class="steps full" data-steps="${esc(run.id)}">${stepsHtml(run, 0)}</ol></section>`
        : "";

    const review = t.status === "review";
    const canRetry = ["blocked", "failed"].includes(t.status);
    const form = review
      ? `<form class="form" data-submit="reject" data-id="${t.id}"><label><span>Reject with a reason</span>
          <textarea rows="2" id="reject-reason" data-draft="reject:${t.id}" placeholder="The worker sees this on its next attempt…">${esc(S.drafts[`reject:${t.id}`] ?? "")}</textarea></label>
          <div class="foot"><label class="check"><input type="checkbox" data-draft="fresh:${t.id}"${S.drafts[`fresh:${t.id}`] ? " checked" : ""}> Throw the branch away and start again from ${esc(st.cfg.mainBranch)}</label>
          <button type="submit" class="btn sm">Reject and reopen</button></div></form>`
      : `<form class="form" data-submit="note" data-id="${t.id}"><label><span>${t.status === "blocked" ? "Answer the question" : "Add a note"}</span>
          <textarea rows="2" id="note-text" data-draft="note:${t.id}" placeholder="Context travels with the ticket: the next worker reads it…">${esc(S.drafts[`note:${t.id}`] ?? "")}</textarea></label>
          <div class="foot">${canRetry ? `<button type="submit" class="btn sm" data-v="retry">Add and send back to work</button>` : ""}<button type="submit" class="btn sm">Add note</button></div></form>`;

    const imgs = d.images ?? [];
    const dropzone = `<button type="button" class="dropzone${imgs.length ? " tile" : ""}" data-act="attach" data-id="${t.id}"><b>Drop images here</b><span>or paste with ${mod === "⌘" ? "⌘V" : "Ctrl+V"} · click to choose files</span></button>`;
    const images = `<section class="images" data-drop="${t.id}"><div class="sec-head"><h2>Images${imgs.length ? ` · ${imgs.length}` : ""}</h2>
        <span class="muted grow" style="font-size:12px">The next worker sees them</span>
        <input type="file" id="attach-input" data-id="${t.id}" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden></div>
      ${
        imgs.length
          ? `<div class="thumbs">${imgs
              .map(
                (im, i) => `<figure class="thumb"><button type="button" class="tb" data-act="images" data-v="${i}" title="${esc(im.name)}"><img src="/api/images/${encodeURIComponent(t.id)}/${encodeURIComponent(im.file)}" alt="${esc(im.name)}" loading="lazy"></button>
                  <figcaption><span class="ell">${esc(im.name)}</span><button type="button" class="ibtn" data-act="unlink-image" data-id="${t.id}" data-v="${esc(im.file)}" aria-label="Unlink ${esc(im.name)}" title="Unlink (removes it from the ticket and deletes the file)">${ICON.x}</button></figcaption></figure>`,
              )
              .join("")}${dropzone}</div>`
          : dropzone
      }</section>`;

    const editable = ["open", "triage"].includes(t.status);
    return `<div class="head"><a class="crumb" href="${back[1]}">${back[0]}</a><span class="crumb-sep">›</span><span class="mono mid">${esc(t.id)}</span>
      <span class="right">${actions.join("")}</span></div>
    <div class="split"><article class="article">
      <div><h1>${esc(t.title)}</h1>
        ${problemHtml(t, d.shots ?? [])}
        ${body ? `<p class="lead">${refs(long ? `${body.slice(0, 700)}…` : body)}</p>${body.length > 700 ? `<button type="button" class="more" data-act="notes">${long ? "Show all" : "Show less"}</button>` : ""}` : ""}
        ${summary ? `<p class="lead sum"><b>Worker summary:</b> ${refs(summary)}</p>` : ""}</div>
      ${
        t.acceptance.length
          ? `<section><h2>Acceptance · ${t.acceptance.length} outcome${t.acceptance.length === 1 ? "" : "s"}${passed ? ", gate passed" : ""}</h2><ul class="accept">${t.acceptance.map((a) => `<li><span class="box${passed ? " on" : ""}">${passed ? "✓" : ""}</span><span>${esc(a)}</span></li>`).join("")}</ul></section>`
          : `<section><h2>Acceptance</h2><p class="muted">None yet: the foreman writes the outcomes when it splits this feature.</p></section>`
      }
      ${images}${changes}${log}
      <section><h2>Activity</h2><ol class="timeline">${timeline(t, d)}</ol>${["done", "split", "dropped", "verify"].includes(t.status) ? "" : form}</section>
    </article>
    <aside class="aside"><dl>
      <dt>Status</dt><dd>${mark(t.status)}${STATUS[t.status]?.[0] ?? t.status}</dd>
      <dt>Priority</dt><dd>${bars(t.priority)}${editable ? `<select aria-label="Priority" data-change="prio" data-id="${t.id}">${[3, 2, 1, 0].map((p) => `<option value="${p}"${p === t.priority ? " selected" : ""}>${PRIO[p]}</option>`).join("")}</select>` : PRIO[t.priority]}</dd>
      <dt>Kind</dt><dd>${esc(t.kind)}</dd>
      ${t.harness ? `<dt>Harness</dt><dd>${esc(t.harness)}${t.harnessProvider ? ` <span class="muted">· ${esc(t.harnessProvider)}</span>` : ""}</dd>` : ""}
      <dt>Source</dt><dd>${esc(t.source)}</dd>
      <dt>Created</dt><dd>${when(slim.createdAt, "Created")}</dd>
      <dt>${t.status === "done" ? "Done" : "Updated"}</dt><dd>${when(slim.updatedAt, t.status === "done" ? "Done" : "Updated")}</dd>
      <dt>Area</dt><dd class="stack">${t.area.length ? t.area.map(esc).join("<br>") : '<span class="muted">not set</span>'}</dd>
      ${t.atlas?.length ? `<dt>Atlas</dt><dd class="stack" style="color:var(--blue)">${t.atlas.map(esc).join("<br>")}</dd>` : ""}
      ${t.verifier ? `<dt>Verifier</dt><dd>${esc(t.verifier)}</dd>` : ""}
      ${t.branch ? `<dt>Branch</dt><dd class="stack">${esc(t.branch)}</dd>` : ""}
      ${t.dependsOn?.length ? `<dt>Depends on</dt><dd class="stack">${t.dependsOn.map((id) => `${mark(byId(id)?.status ?? "dropped", "", "sm")} ${refs(id)}`).join("<br>")}</dd>` : ""}
      ${tickets().some((x) => x.dependsOn.includes(t.id)) ? `<dt>Needed by</dt><dd class="stack">${tickets().filter((x) => x.dependsOn.includes(t.id)).map((x) => `${mark(x.status, "", "sm")} ${refs(x.id)}`).join("<br>")}</dd>` : ""}
      <dt>Attempts</dt><dd>${t.attempts} of ${st.cfg.maxAttempts} used</dd>
      <dt>Tests</dt><dd>${t.testBudget ?? Math.max(st.cfg.testBudget, t.acceptance.length + 2)} budget</dd>
      <dt>Cost</dt><dd style="font-weight:500">${money(slim.cost)}</dd>
    </dl>${family(slim)}</aside></div>`;
  }

  // ------------------------------------------------------------------ board, roadmap, report (one page each)

  function cardMeta(t) {
    const b = S.state.backlog.find((x) => x.id === t.id);
    if (t.status === "open") return b?.hint === "next" ? ["● Next", "ok"] : b?.hint === "busy" ? ["area busy", ""] : b?.hint === "waiting" ? ["waiting", ""] : b?.auto ? ["new", ""] : [`#${S.state.backlog.indexOf(b) + 1}`, ""];
    if (t.status === "triage") return [t.source, ""];
    if (t.status === "claimed") {
      const r = activeRuns().find((x) => x.ticket === t.id);
      return t.attempts ? [`try ${t.attempts + 1}`, "warn"] : [r ? `<span data-since="${r.t}">${dur(Date.now() - Date.parse(r.t))}</span>` : "starting", ""];
    }
    if (t.status === "review") return ["gate passed", "ok"];
    if (t.status === "verify") return [`merged ${ago(t.updatedAt)}`, ""];
    if (t.status === "done") return ["survived", ""];
    if (t.status === "blocked") return ["needs answer", "warn"];
    if (t.status === "failed") return [`${t.attempts}/${S.state.cfg.maxAttempts} tries`, "warn"];
    return ["", ""];
  }

  function pageBoard() {
    const st = S.state;
    const cols = ["open", "triage", "claimed", "review", "verify", "blocked", "failed"]; // done: its own page
    const order = new Map(st.backlog.map((b, i) => [b.id, i]));
    const board = cols
      .map((s) => {
        const ts = withStatus(s).sort((a, b) => (s === "open" ? order.get(a.id) - order.get(b.id) : b.updatedAt.localeCompare(a.updatedAt)));
        const all = S.ui.boardMore[s];
        const shown = all ? ts : ts.slice(0, 4);
        const dropAll =
          ts.length && ["open", "triage", "review", "blocked", "failed"].includes(s)
            ? `<button type="button" class="dropall" data-act="dropall" data-v="${s}" title="Drop every ${esc(STATUS[s][0].toLowerCase())} ticket">Drop all</button>`
            : "";
        return `<div class="col"><div class="colh">${mark(s)}${STATUS[s][0]}<span class="n">${ts.length}</span>${dropAll}</div>
          ${shown
            .map((t) => {
              const [meta, cls] = cardMeta(t);
              return `<a class="card" href="${link(t.id)}" data-ctx="${t.id}"><span class="id">${esc(t.id)}</span><span class="t">${esc(t.title)}</span><span class="meta"><span class="chip">${esc(t.kind)}</span>${hchip(t)}<span class="${cls}">${meta}</span></span></a>`;
            })
            .join("")}
          ${ts.length > 4 ? `<button type="button" class="morebtn" data-act="boardmore" data-v="${s}">${all ? "Show fewer" : `+ ${ts.length - 4} more`}</button>` : ""}</div>`;
      })
      .join("");

    return `<div class="head"><h1>Board</h1><span class="right muted" style="font-size:12px"><a href="#/done">Done ${withStatus("done").length}</a> · hidden: split ${withStatus("split").length} · dropped ${withStatus("dropped").length}</span></div>
    <div class="board-wrap"><div class="board">${board}</div></div>`;
  }

  const DONE_PER_PAGE = 50;

  /** Merged tickets whose verification held up, newest first, 50 a page (#/done/<n>). A problem found later is a follow-up ticket. */
  function pageDone() {
    const ts = withStatus("done").sort((a, b) => (b.doneAt ?? b.updatedAt).localeCompare(a.doneAt ?? a.updatedAt));
    const pages = Math.max(1, Math.ceil(ts.length / DONE_PER_PAGE));
    const p = Math.min(pages, Math.max(1, Number.parseInt(S.route.id, 10) || 1));
    const from = (p - 1) * DONE_PER_PAGE;
    const shown = ts.slice(from, from + DONE_PER_PAGE);
    const step = (n, label) => (n >= 1 && n <= pages ? `<a class="btn sm" href="#/done/${n}">${label}</a>` : `<button type="button" class="btn sm" disabled>${label}</button>`);
    const pager =
      pages > 1
        ? `<nav class="pager" aria-label="Done pages">${step(p - 1, "← Newer")}<span class="muted">${from + 1}–${from + shown.length} of ${ts.length} · page ${p} of ${pages}</span>${step(p + 1, "Older →")}</nav>`
        : "";
    return `<div class="head"><h1>Done</h1><span class="muted">${ts.length} merged and verified · ${money(ts.reduce((n, t) => n + (t.cost || 0), 0))} spent · found a problem? open one and create a follow-up</span></div>
      ${
        ts.length
          ? shown
              .map((t) => `<div class="pickrow" data-ctx="${t.id}"><span class="pick"></span><a href="${link(t.id)}" class="row done">${mark("done")}<span class="title"><span class="ell" title="${esc(t.title)}">${esc(t.title)}</span>${hchip(t)}</span><span class="chip">${esc(t.kind)}</span><span class="mono cost" title="Total spent on this ticket">${t.cost ? money(t.cost) : "—"}</span>${when(t.doneAt ?? t.updatedAt, "Done")}<span class="chip mono id">${esc(t.id)}</span></a></div>`)
              .join("") + pager
          : `<p class="empty">Nothing is done yet.</p>`
      }`;
  }

  // ------------------------------------------------------------------ graph (how tickets relate)
  // Every ticket that has left the backlog and isn't done yet ("Show done" brings those back), laid out left
  // to right in dependency order. Backlog tickets appear too, faded, when something on the graph links to them. Pan by dragging, zoom with the wheel.

  const G = { w: 232, h: 70, col: 300, row: 88, gap: 64, maxRow: 2400 };
  const PULSE_MS = 1600; // keep equal to the .gn.live animation length in app.css
  const LINKS = { dep: "Depends on", parent: "Split from", mention: "Mentions" };

  function graphModel() {
    const opt = S.ui.graphOpt;
    const all = tickets();
    const focus = S.ui.graphFocus; // opened from a ticket: always shown, whatever its status
    // a split feature whose tickets have all settled counts as done (or dropped, if none of them shipped)
    const kids = new Map();
    for (const t of all) if (t.parent) kids.set(t.parent, [...(kids.get(t.parent) ?? []), t]);
    const settled = (t, depth = 0) => {
      const k = t.status === "split" && depth < 8 ? kids.get(t.id)?.map((c) => settled(c, depth + 1)) : null;
      if (!k?.length || !k.every((s) => s === "done" || s === "dropped")) return t.status;
      return k.includes("done") ? "done" : "dropped";
    };
    const hidden = (t) => t.id !== focus && ((!opt.dropped && settled(t) === "dropped") || (!opt.done && settled(t) === "done"));
    const core = new Set(all.filter((t) => (t.status !== "open" || t.id === focus) && !hidden(t)).map((t) => t.id));
    const edges = [];
    const seen = new Set();
    const add = (kind, a, b) => {
      const key = [a, b].sort().join("|");
      if (a === b || seen.has(key) || !opt[kind] || !byId(a) || !byId(b)) return;
      if (hidden(byId(a)) || hidden(byId(b))) return; // a done or dropped ticket stays off even when linked
      if (!core.has(a) && !core.has(b)) return; // both still in the backlog: not this page's business
      seen.add(key);
      edges.push({ kind, a, b }); // a → b: b builds on / was split from / mentions a
    };
    for (const t of all) for (const d of t.dependsOn) add("dep", d, t.id);
    for (const t of all) if (t.parent) add("parent", t.parent, t.id);
    for (const t of all) for (const m of t.mentions) add("mention", m, t.id);
    const ids = new Set(core);
    for (const e of edges) ids.add(e.a).add(e.b);
    const linked = new Set(edges.flatMap((e) => [e.a, e.b]));
    const nodes = [...ids].filter((id) => !opt.unlinked || linked.has(id) || id === focus).map(byId);
    const keep = new Set(nodes.map((n) => n.id));
    return { nodes, edges: edges.filter((e) => keep.has(e.a) && keep.has(e.b)) };
  }

  /** Columns by longest path (deps and splits point right), components packed into shelves. */
  function graphLayout({ nodes, edges }) {
    const into = new Map(nodes.map((n) => [n.id, []]));
    const nbrs = new Map(nodes.map((n) => [n.id, []]));
    for (const e of edges) {
      if (e.kind !== "mention") into.get(e.b).push(e.a);
      nbrs.get(e.a).push(e.b);
      nbrs.get(e.b).push(e.a);
    }
    // longest path from a root; the pass cap keeps a hand-made cycle from spinning forever
    const layer = new Map(nodes.map((n) => [n.id, 0]));
    for (let pass = 0, moved = true; moved && pass < nodes.length; pass++) {
      moved = false;
      for (const n of nodes)
        for (const p of into.get(n.id))
          if (layer.get(p) + 1 > layer.get(n.id)) {
            layer.set(n.id, layer.get(p) + 1);
            moved = true;
          }
    }
    // connected components, biggest first
    const comp = [];
    const done = new Set();
    for (const n of nodes) {
      if (done.has(n.id)) continue;
      const ids = [];
      const stack = [n.id];
      done.add(n.id);
      while (stack.length) {
        const id = stack.pop();
        ids.push(id);
        for (const m of nbrs.get(id)) if (!done.has(m)) done.add(m), stack.push(m);
      }
      comp.push(ids);
    }
    const rank = (id) => ["review", "failed", "blocked", "claimed", "triage", "verify", "open", "split", "done", "dropped"].indexOf(byId(id).status);
    comp.sort((a, b) => b.length - a.length || rank(a[0]) - rank(b[0]));

    const pos = new Map();
    let x0 = 0;
    let y0 = 0;
    let shelf = 0;
    for (const ids of comp) {
      const min = Math.min(...ids.map((id) => layer.get(id)));
      const cols = [];
      for (const id of ids) (cols[layer.get(id) - min] ??= []).push(id);
      // order each column by where its neighbours sit, a few sweeps
      const at = new Map();
      cols.forEach((c) => c.sort((a, b) => rank(a) - rank(b)).forEach((id, i) => at.set(id, i)));
      for (let sweep = 0; sweep < 4; sweep++)
        for (const c of cols) {
          if (!c) continue;
          const bary = (id) => {
            const ns = nbrs.get(id).filter((m) => at.has(m));
            return ns.length ? ns.reduce((s, m) => s + at.get(m), 0) / ns.length : at.get(id);
          };
          c.sort((a, b) => bary(a) - bary(b)).forEach((id, i) => at.set(id, i));
        }
      const width = cols.length * G.col - (G.col - G.w);
      const height = Math.max(...cols.map((c) => c?.length ?? 0)) * G.row - (G.row - G.h);
      if (x0 > 0 && x0 + width > G.maxRow) {
        x0 = 0;
        y0 += shelf + G.gap;
        shelf = 0;
      }
      cols.forEach((c, ci) => c?.forEach((id, ri) => pos.set(id, { x: x0 + ci * G.col, y: y0 + ri * G.row + (height - (c.length * G.row - (G.row - G.h))) / 2 })));
      x0 += width + G.gap;
      shelf = Math.max(shelf, height);
    }
    return pos;
  }

  function pageGraph() {
    const model = graphModel();
    const pos = graphLayout(model);
    const v = S.ui.graph;
    const edge = (e) => {
      const a = pos.get(e.a);
      const b = pos.get(e.b);
      let d;
      if (b.x > a.x) {
        const [x1, y1, x2, y2] = [a.x + G.w, a.y + G.h / 2, b.x, b.y + G.h / 2];
        const c = Math.max(40, (x2 - x1) / 2);
        d = `M${x1},${y1} C${x1 + c},${y1} ${x2 - c},${y2} ${x2},${y2}`;
      } else {
        // same column (or pointing back): loop out to the right
        const [x1, y1, x2, y2] = [a.x + G.w, a.y + G.h / 2, b.x + G.w, b.y + G.h / 2];
        const c = 50 + Math.abs(y2 - y1) / 4;
        d = `M${x1},${y1} C${x1 + c},${y1} ${x2 + c},${y2} ${x2},${y2}`;
      }
      return `<path class="ge ${e.kind}" data-a="${e.a}" data-b="${e.b}" d="${d}"${e.kind === "mention" ? "" : ` marker-end="url(#garrow-${e.kind})"`}/>`;
    };
    const node = (t) => {
      const p = pos.get(t.id);
      const [label, c] = STATUS[t.status] ?? STATUS.open;
      const wait = t.dependsOn.filter((d) => !["verify", "done", "dropped", undefined].includes(byId(d)?.status)).length;
      const sub = `${t.id} · ${label}${t.harness ? ` · ${t.harness}` : ""}${t.status === "open" ? " (backlog)" : ""}${wait && ["open", "triage"].includes(t.status) ? ` · waiting on ${wait}` : ""}`;
      // being worked on: pulses green. The graph is redrawn on every state update, so the delay is taken
      // from the clock to keep the pulse in phase instead of restarting it
      const live = t.status === "claimed" ? ` live" style="--pulse-at:-${Date.now() % PULSE_MS}ms` : "";
      return `<a href="${link(t.id)}" class="gn${t.status === "open" ? " faded" : ""}${t.id === S.ui.graphFocus ? " focus" : ""}${live}" data-id="${t.id}" data-ctx="${t.id}" transform="translate(${p.x},${p.y})">
        <title>${esc(t.title)}</title>
        <rect width="${G.w}" height="${G.h}" rx="6"/><rect x="3" y="3" width="4" height="${G.h - 6}" rx="2" fill="${c}"/>
        <foreignObject x="12" y="6" width="${G.w - 20}" height="${G.h - 12}"><div xmlns="http://www.w3.org/1999/xhtml" class="gtx">
          <div class="t">${esc(t.title)}</div><div class="s" style="color:${c}">${esc(sub)}</div></div></foreignObject></a>`;
    };
    const opt = S.ui.graphOpt;
    const toggle = (k, label, cls = "") =>
      `<label class="check gk"><input type="checkbox" data-gopt="${k}"${opt[k] ? " checked" : ""}>${cls ? `<svg width="22" height="8" aria-hidden="true"><path class="ge ${cls}" d="M1,4 H21"/></svg>` : ""}${label}</label>`;
    const empty = !model.nodes.length;
    return `<div class="head"><h1>Graph</h1><span class="muted">${model.nodes.length} tickets · ${model.edges.length} links · drag to pan, scroll to zoom, click a ticket to open it</span>
        <span class="right">${toggle("dep", LINKS.dep, "dep")}${toggle("parent", LINKS.parent, "parent")}${toggle("mention", LINKS.mention, "mention")}
          <span class="sep"></span>${toggle("unlinked", "Only linked")}${toggle("done", "Show done")}${toggle("dropped", "Show dropped")}
          <span class="zoom"><button type="button" class="btn sm" data-act="gzoom" data-v="out" aria-label="Zoom out">−</button><span class="mono dim" id="gk">${Math.round(v.k * 100)}%</span><button type="button" class="btn sm" data-act="gzoom" data-v="in" aria-label="Zoom in">+</button><button type="button" class="btn sm" data-act="gzoom" data-v="fit">Fit</button></span></span></div>
      ${
        empty
          ? `<p class="empty">No tickets to show.</p>`
          : `<div class="gwrap" id="gwrap"><svg class="graph" id="gsvg"><defs>${["dep", "parent"].map((k) => `<marker id="garrow-${k}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" class="ga ${k}"/></marker>`).join("")}</defs>
          <g id="gview" transform="translate(${v.x},${v.y}) scale(${v.k})">${model.edges.map(edge).join("")}${model.nodes.map(node).join("")}</g></svg></div>`
      }`;
  }

  /** Fit the whole graph in view (first visit, or the Fit button). */
  function graphFit() {
    const wrap = document.getElementById("gwrap");
    const g = document.getElementById("gview");
    if (!wrap || !g) return;
    const b = g.getBBox();
    if (!b.width) return;
    const pad = 24;
    const k = Math.min(1.2, Math.max(0.08, Math.min((wrap.clientWidth - 2 * pad) / b.width, (wrap.clientHeight - 2 * pad) / b.height)));
    S.ui.graph = { k, x: (wrap.clientWidth - b.width * k) / 2 - b.x * k, y: pad - b.y * k, fitted: true };
    graphApply();
  }
  /** Centre one ticket in view at a readable zoom (Open in graph). */
  function graphCentre(id) {
    const wrap = document.getElementById("gwrap");
    const m = /translate\(([-\d.]+),([-\d.]+)\)/.exec(document.querySelector(`#gview .gn[data-id="${id}"]`)?.getAttribute("transform") ?? "");
    if (!wrap || !m) return graphFit();
    const k = Math.max(S.ui.graph.k, 1);
    S.ui.graph = { k, x: wrap.clientWidth / 2 - (Number(m[1]) + G.w / 2) * k, y: wrap.clientHeight / 2 - (Number(m[2]) + G.h / 2) * k, fitted: true };
    graphApply();
  }
  function graphApply() {
    const v = S.ui.graph;
    document.getElementById("gview")?.setAttribute("transform", `translate(${v.x},${v.y}) scale(${v.k})`);
    const label = document.getElementById("gk");
    if (label) label.textContent = `${Math.round(v.k * 100)}%`;
  }
  /** Zoom by `f` keeping the point (px, py) of the viewport where it is. */
  function graphZoom(f, px, py) {
    const v = S.ui.graph;
    const k = Math.min(3, Math.max(0.08, v.k * f));
    v.x = px - ((px - v.x) * k) / v.k;
    v.y = py - ((py - v.y) * k) / v.k;
    v.k = k;
    graphApply();
  }

  function pageRoadmap() {
    const st = S.state;
    const rows = st.roadmap.rows;
    const n = (s) => rows.filter((r) => r.state === s).length;
    const RM = { finished: mark("done"), active: mark("claimed"), queued: `<span class="st" style="--c:#3A3A40"></span>`, skipped: `<span class="st full" style="--c:#F07A5A"></span>` };
    const rmMeta = (r) => {
      if (r.state === "active") {
        const kids = tickets().filter((k) => k.parent === r.ticket);
        return kids.length ? `${kids.filter((k) => k.status === "done").length} of ${kids.length} done` : (STATUS[r.ticketStatus]?.[0].toLowerCase() ?? "active");
      }
      return { finished: "finished", queued: "not imported", skipped: "done in the file" }[r.state];
    };
    // the interesting part of a long roadmap is around what is in flight
    const firstLive = Math.max(0, rows.findIndex((r) => r.state === "active" || r.state === "queued") - 2);
    const shownRows = S.ui.roadmapAll ? rows : rows.slice(firstLive, firstLive + 8);
    const roadmap = !st.roadmap.file
      ? `<p class="empty" style="padding-left:0">No roadmap file is set (roadmap.file in foundary.config.js).</p>`
      : st.roadmap.error
        ? `<p class="empty warn" style="padding-left:0">${esc(st.roadmap.error)}</p>`
        : `<div class="rmbar" role="img" aria-label="${n("finished")} finished, ${n("active")} active, ${n("queued")} queued, ${n("skipped")} skipped">
            <span style="flex:${n("finished")};background:#4CC38A"></span><span style="flex:${n("active")};background:#E5C04B"></span><span style="flex:${n("queued")};background:#3A3A40"></span><span style="flex:${n("skipped")};background:#F07A5A"></span></div>
          <ul class="rm">${shownRows.map((r) => `<li>${RM[r.state]}${r.ticket ? `<a class="ell" href="${link(r.ticket)}">${esc(r.title)}</a>` : `<span class="ell">${esc(r.title)}</span>`}<span>${esc(rmMeta(r))}</span></li>`).join("")}</ul>
          <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">${rows.length > 8 ? `<button type="button" class="btn sm" data-act="roadmapall">${S.ui.roadmapAll ? "Show fewer" : `Show all ${rows.length}`}</button>` : ""}
            <button type="button" class="btn sm" data-act="import"${n("queued") ? "" : " disabled"}>Import next item</button></div>`;

    return `<div class="head"><h1>Roadmap</h1><span class="muted">${rows.length} items · ${n("finished")} finished · ${n("active")} active · ${n("queued")} queued · ${n("skipped")} skipped</span></div>
    <div class="panels"><section>${roadmap}</section></div>`;
  }

  // Reports: one column, most actionable first. Numbers → what to do → where the money went → why gates fail.
  function pageReports() {
    const st = S.state;
    const R = st.report.live;
    const prev = st.report.previous;
    const delta = prev?.cost?.perSurvived && R.cost.perSurvived ? Math.round((R.cost.perSurvived / prev.cost.perSurvived - 1) * 100) : null;
    const verified = R.outcomes.survived + R.outcomes.regressed;
    const hits = R.repeats.reduce((s, c) => s + c.count, 0);
    const runs = (R.cost.groups ?? []).reduce((s, g) => s + g.runs, 0);
    const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
    const stats = `<div class="stats">
        <div><div class="l">Spend</div><div class="v">${money(R.cost.total)} <small>${plural(runs, "agent run")}</small></div></div>
        <div><div class="l">Cost per survived change</div><div class="v">${R.cost.perSurvived === null ? "–" : money(R.cost.perSurvived)} ${delta === null ? "" : `<small class="${delta <= 0 ? "ok" : "warn"}">${delta > 0 ? "+" : "−"}${Math.abs(delta)}% vs last report</small>`}</div></div>
        <div><div class="l">Survival rate</div><div class="v">${R.outcomes.survivalRate === null ? "–" : `${Math.round(R.outcomes.survivalRate * 100)}%`} <small>${R.outcomes.survived} of ${verified} verified</small></div></div>
        <div><div class="l">Repeated questions</div><div class="v">${R.repeats.length} <small>${plural(hits, "hit")}</small></div></div></div>`;

    const gates = Object.entries(R.gate.byCheck).sort((a, b) => b[1] - a[1]);
    const maxGate = Math.max(1, ...gates.map((g) => g[1]));
    const bars = gates.length
      ? gates.map(([name, c]) => `<div class="gate"><span class="soft ell">${esc(name)}</span><span class="track"><i style="width:${(c / maxGate) * 100}%"></i></span><span>${c}</span></div>`).join("")
      : `<p class="muted note">None in ${plural(R.gate.runs, "run")}.</p>`;
    const causes = R.gate.byReason?.length
      ? `<table class="tbl causes"><thead><tr><th>Check</th><th>Cause</th><th>Runs</th><th>Tickets</th></tr></thead><tbody>${R.gate.byReason
          .slice(0, 10)
          .map((g) => `<tr><td class="dim">${esc(g.check)}</td><td class="wrap">${esc(g.reason)}</td><td>${g.runs}</td><td>${g.tickets}</td></tr>`)
          .join("")}</tbody></table>`
      : `<p class="muted note">No cause has repeated yet.</p>`;

    return `<div class="head"><h1>Reports</h1><span class="muted">Monitor report · last ${R.windowDays} days, live${st.report.saved ? ` · saved ${esc(st.report.saved)}.md` : " · no saved report yet"}</span></div>
    <div class="reports">
      <div class="full">${stats}</div>
      ${usageByDay(R.daily)}
      ${costTable(R.cost)}
      <section class="full"><h3>Gate failures <span class="muted sub">· ${plural(R.gate.runs, "gate run")}</span></h3>
        <div class="gates"><div>${bars}</div><div><h4>Recurring causes</h4>${causes}</div></div></section>
    </div>`;
  }

  // usage by day: a group keeps its colour whichever groups a day has
  const USAGE_GROUPS = [["workers", "Workers", "#338CED"], ["scribe", "Scribe", "#E76624"], ["monitor", "Monitor", "#00A888"], ["foreman", "Foreman", "#D28E05"], ["sensors", "Sensors", "#E24D8B"], ["other", "Other", "#8A8A93"]];
  const USAGE_BY = { cost: ["Cost", money], tokens: ["Tokens", (n) => compact(n)], runs: ["Runs", (n) => n.toLocaleString()] };

  /** Day-on-day usage: one column per day (UTC, like the daily budget) stacked by group, or the same as a table. */
  function usageByDay(days) {
    const wrap = (body, right = "") => `<section class="full usage"><div class="usage-head"><h3>Usage by day <span class="muted sub">· UTC days${S.ui.usageBy === "tokens" ? " · input + output, without cache" : ""}</span></h3>${right}</div>${body}</section>`;
    if (!days) return wrap(`<p class="muted note">Restart the dashboard (bun foundary ui) to see usage by day.</p>`);
    if (!days.length) return wrap(`<p class="muted note">No agent runs in the last 30 days.</p>`);
    const by = S.ui.usageBy;
    const [, fmt] = USAGE_BY[by];
    const todayUtc = new Date().toISOString().slice(0, 10);
    const name = (d, o = { day: "numeric", month: "short" }) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { ...o, timeZone: "UTC" });
    const change = (i) => (i > 0 && days[i - 1][by] ? Math.round((days[i][by] / days[i - 1][by] - 1) * 100) : null);
    const signed = (c) => (c === null ? "–" : `${c > 0 ? "+" : c < 0 ? "−" : ""}${Math.abs(c)}%`);

    // today is still filling up, so the comparison is between the last two whole days
    const whole = days.findLastIndex((d) => d.day < todayUtc);
    const now = days.find((d) => d.day === todayUtc);
    const summary = [
      now ? `Today so far <b>${fmt(now[by])}</b>` : "",
      whole >= 0 ? `${name(days[whole].day)} <b>${fmt(days[whole][by])}</b>${change(whole) === null ? "" : ` (${signed(change(whole))} on the day before)`}` : "",
    ].filter(Boolean).join(" · ");
    const controls = `<div class="usage-ctl"><span class="mode" role="group" aria-label="Measure">${Object.entries(USAGE_BY)
      .map(([k, [l]]) => `<button type="button" id="usage-${k}" aria-pressed="${by === k}" data-act="usageby" data-v="${k}">${l}</button>`)
      .join("")}</span><button type="button" class="btn sm" id="usage-view" data-act="usagetable">${S.ui.usageTable ? "Show chart" : "Show table"}</button></div>`;

    const used = USAGE_GROUPS.filter(([k]) => days.some((d) => d.groups[k]));
    if (S.ui.usageTable) {
      const rows = days
        .map((d, i) => `<tr><td>${name(d.day)}${d.day === todayUtc ? ' <span class="muted">so far</span>' : ""}</td>${used.map(([k]) => `<td>${d.groups[k] ? fmt(d.groups[k][by]) : "–"}</td>`).join("")}<td class="num">${fmt(d[by])}</td><td>${d.day === todayUtc ? "–" : signed(change(i))}</td><td class="dim">${compact(d.cacheReadTokens)}</td></tr>`)
        .reverse()
        .join("");
      return wrap(`<p class="note soft">${summary}</p><div class="scroll"><table class="tbl"><thead><tr><th>Day</th>${used.map(([, l]) => `<th>${l}</th>`).join("")}<th>Total</th><th>Day on day</th><th>Cache read tokens</th></tr></thead><tbody>${rows}</tbody></table></div>`, controls);
    }

    // a round axis: the smallest 1, 2 or 5 × 10ⁿ step that covers the tallest day in at most 4 steps
    const peak = Math.max(...days.map((d) => d[by]));
    const raw = (peak || 1) / 4;
    const pow = 10 ** Math.floor(Math.log10(raw));
    const step = Math.max([1, 2, 5, 10].find((m) => m * pow >= raw * 0.9999) * pow, by === "cost" ? 0.01 : 1);
    const steps = Math.max(1, Math.ceil(peak / step - 1e-9));
    const top = step * steps;
    const tick = (v) => (by === "cost" ? `$${step < 1 ? v.toFixed(2) : v.toLocaleString()}` : by === "tokens" ? compact(v).replace(".0", "") : v.toLocaleString());
    const grid = Array.from({ length: steps + 1 }, (_, i) => `<i style="bottom:${(i / steps) * 100}%"><span>${tick(i * step)}</span></i>`).join("");
    const every = Math.ceil(days.length / 10);
    const peakAt = days.findIndex((d) => d[by] === peak);
    const cols = days
      .map((d, i) => {
        const parts = used.filter(([k]) => d.groups[k]?.[by]);
        const last = i === days.length - 1;
        const title = `${name(d.day, { weekday: "short", day: "numeric", month: "short" })}${d.day === todayUtc ? ", so far" : ""}`;
        const c = d.day === todayUtc ? null : change(i);
        const label = `${title}: ${fmt(d[by])}${c === null ? "" : `, ${signed(c)} on the day before`}. ${parts.map(([k, l]) => `${l} ${fmt(d.groups[k][by])}`).join(", ")}`;
        // dates are counted back from the newest day, which always has one; a phone drops every other
        const back = days.length - 1 - i;
        const dated = back % every === 0;
        const alt = days.length > 6 && (back / every) % 2 === 1;
        return `<div class="ucol${i >= days.length / 2 ? " left" : ""}" id="ucol-${d.day}" tabindex="0" role="img" aria-label="${esc(label)}">
          <div class="ubar" style="height:${(d[by] / top) * 100}%">${d[by] && (last || (i === peakAt && (days.length <= 10 || back > 2))) ? `<b>${fmt(d[by])}</b>` : ""}${parts.map(([k, , color]) => `<i style="flex-grow:${(d.groups[k][by] / d[by]) * 100};background:${color}"></i>`).join("")}</div>
          ${dated ? `<span class="uday${alt ? " alt" : ""}">${d.day === todayUtc ? "Today" : name(d.day)}</span>` : ""}
          <div class="utip" aria-hidden="true"><div class="muted">${title}</div><div><b>${fmt(d[by])}</b> <span class="muted">${c === null ? "" : `${signed(c)} on the day before`}</span></div>${parts.map(([k, l, color]) => `<div class="ukey"><i style="background:${color}"></i><b>${fmt(d.groups[k][by])}</b><span class="muted">${l}</span></div>`).join("")}</div></div>`;
      })
      .join("");
    const legend = used.length > 1 ? `<div class="ulegend">${used.map(([, l, color]) => `<span><i style="background:${color}"></i>${l}</span>`).join("")}</div>` : "";
    return wrap(`<p class="note soft">${summary}</p>${legend}<div class="uplot"><div class="ugrid" aria-hidden="true">${grid}</div><div class="ucols">${cols}</div></div>`, controls);
  }

  /** Where the money went: workers, sensors, scribe, foreman and monitor, each split by agent, then the dearest tickets. */
  function costTable(cost) {
    const groups = cost.groups ?? [];
    if (!groups.length)
      return `<section class="full"><h3>Cost breakdown</h3><p class="muted note">${cost.total ? "Restart the dashboard (bun foundary ui) to see the breakdown." : "No agent runs in this window."}</p></section>`;
    const total = cost.total || groups.reduce((s, g) => s + g.cost, 0) || 1;
    const tok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
    const mins = (ms) => (ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)}h` : `${Math.round(ms / 60_000)}m`);
    const share = (c) => `<td class="share"><span class="track"><i style="width:${(c / total) * 100}%"></i></span><span>${Math.round((c / total) * 100)}%</span></td>`;
    const row = (l, name, cls) => `<tr class="${cls}"><td class="ell">${name}</td><td>${l.runs}</td><td class="${l.failed ? "warn" : "dim"}">${l.failed}</td>
      <td>${l.runs ? Math.round(l.turns / l.runs) : "–"}</td><td>${tok(l.inputTokens)} / ${tok(l.outputTokens)}</td><td class="dim">${tok(l.cacheReadTokens)}</td>
      <td>${mins(l.durationMs)}</td><td>${l.runs ? money(l.cost / l.runs) : "–"}</td><td class="num">${money(l.cost)}</td>${share(l.cost)}</tr>`;
    const harnesses = (cost.harnesses ?? [])
      .map(
        (h) =>
          row(h, `${esc(h.provider)} <span class="muted">· ${esc(h.category)}</span>${h.estimated ? ` <span class="muted" title="${esc(`${money(h.estimated)} priced from tokens: this harness reports no cost`)}">est.</span>` : ""}`, "grp") +
          h.models.map((m) => row(m, esc(m.model), "sub")).join(""),
      )
      .join("");
    const body = groups
      .map((g) => row(g, esc(g.label), "grp") + (g.agents.length > 1 || g.agents[0]?.agent !== g.key ? g.agents.map((a) => row(a, esc(a.agent), "sub")).join("") : ""))
      .join("");
    const top = (cost.topTickets ?? []).filter((t) => t.cost > 0);
    const tickets = top.length
      ? `<section><h3>Most expensive tickets</h3><div class="scroll"><table class="tbl"><thead><tr><th>Ticket</th><th>Status</th><th>Runs</th><th>Failed</th><th>Cost</th><th>Share</th></tr></thead><tbody>${top
          .map((t) => `<tr><td class="ell"><a href="${link(t.id)}"><span class="mono dim">${esc(t.id)}</span> ${esc(t.title ?? "")}</a> ${hchip(t)}</td><td class="dim">${esc(t.status ?? "–")}</td><td>${t.runs}</td><td class="${t.failed ? "warn" : "dim"}">${t.failed}</td><td class="num">${money(t.cost)}</td>${share(t.cost)}</tr>`)
          .join("")}</tbody></table></div></section>`
      : "";
    return `<section class="${top.length ? "" : "full"}"><h3>Cost breakdown <span class="muted sub">· by agent</span></h3>
      <div class="scroll"><table class="tbl"><thead><tr><th>Agent</th><th>Runs</th><th>Failed</th><th>Avg turns</th><th>Tokens in / out</th><th>Cache read</th><th>Time</th><th>Per run</th><th>Cost</th><th>Share</th></tr></thead>
      <tbody>${body}</tbody></table></div>
      ${harnesses ? `<h3>Cost by harness <span class="muted sub">· provider and category, then model</span></h3>
      <div class="scroll"><table class="tbl"><thead><tr><th>Harness</th><th>Runs</th><th>Failed</th><th>Avg turns</th><th>Tokens in / out</th><th>Cache read</th><th>Time</th><th>Per run</th><th>Cost</th><th>Share</th></tr></thead>
      <tbody>${harnesses}</tbody></table></div>` : ""}</section>${tickets}`;
  }

  // ------------------------------------------------------------------ improvements

  // isNew: not dismissed (a dismissed one never comes back); unread: its page not opened since it last happened
  const newImprovements = () => (S.state.improvements ?? []).filter((i) => i.isNew);
  const unreadImprovements = () => (S.state.improvements ?? []).filter((i) => i.unread);
  const RULE_LABEL = { proposal: "Proposal", "no-change": "No change", crash: "Crash", worktree: "Worktree", "rebase-gate": "Gate after rebase", "merge-conflict": "Merge conflict", "no-deps": "Setup", "harness-start": "Harness", "out-of-attempts": "Failed", "gate-check": "Gate", "agent-failed": "Agent runs", rejected: "Rejected", blocked: "Blocked" };

  // what each kind of problem means: the detail page's lead paragraph
  const RULE_WHY = {
    "no-change": "Workers finished their run without changing anything, so the attempt produced nothing to review. Usually the work was already done, the ticket was unclear, or the worker couldn't find where to make the change.",
    crash: "Worker runs crashed instead of finishing. Every crash burns an attempt and leaves the ticket where it was.",
    worktree: "The factory couldn't set up a clean worktree for a ticket, so the worker never got to start.",
    "rebase-gate": "Work passed its own gate, then failed again after being rebased onto main: parallel tickets are stepping on each other.",
    "merge-conflict": "Finished work couldn't merge cleanly into main, so it has to be redone or untangled by hand.",
    "no-deps": "The gate that runs when you accept a branch had no installed dependencies, so it failed for reasons unrelated to the change.",
    "harness-start": "An agent harness died before its first turn. Nothing sent to it can succeed until it starts.",
    "out-of-attempts": "Tickets used every attempt and still failed: work the factory gave up on.",
    "gate-check": "Workers keep tripping the same gate check. The rule they break isn't reaching them, or it could be fixed mechanically.",
    "agent-failed": "Agent runs end on the same error again and again, wasting attempts and time.",
    rejected: "You keep sending finished work back. Something you expect isn't written down where workers see it.",
    blocked: "Tickets stop to ask the same question, and each one waits on you until it's answered.",
  };
  const impLink = (id) => `#/improvements/${encodeURIComponent(id)}`;
  const impButton = (i) =>
    i.isNew
      ? `<button type="button" class="btn sm" data-act="impdismiss" data-id="${esc(i.id)}">Dismiss</button>`
      : `<button type="button" class="btn sm" data-act="imprestore" data-id="${esc(i.id)}" title="Dismissed ${esc(new Date(i.dismissedAt).toLocaleString())}">Restore</button>`;
  // the table's row action: the backlog's x to dismiss, or Restore for a dismissed one
  const impRowAct = (i) =>
    i.isNew
      ? `<button class="ibtn act" type="button" data-act="impdismiss" data-id="${esc(i.id)}" aria-label="Dismiss suggestion" title="Dismiss">${ICON.x}</button>`
      : `<button type="button" class="btn sm" data-act="imprestore" data-id="${esc(i.id)}" title="Dismissed ${esc(new Date(i.dismissedAt).toLocaleString())}">Restore</button>`;

  /** The monitor's proposals, then repeated failures and blockages, grouped: one row each, opening a page that explains it. */
  function pageImprovements() {
    if (S.route.id) return pageImprovement(decodeURIComponent(S.route.id));
    const all = S.state.improvements ?? [];
    const fresh = all.filter((i) => i.isNew);
    const old = all.filter((i) => !i.isNew);
    const row = (i) => `<tr class="${i.isNew ? "fresh" : "gone"} imp-row" data-act="impopen" data-v="${esc(i.id)}">
      <td class="imp-what"><div class="imp-line">${i.unread ? `<span class="tag-new">new</span>` : ""}<a class="imp-title" href="${impLink(i.id)}">${esc(i.title)}</a>
        <span class="imp-chips"><span class="chip">${esc(RULE_LABEL[i.rule] ?? i.rule)}</span></span></div></td>
      <td>${i.count}</td>
      <td>${i.tickets.length || `<span class="dim">–</span>`}</td>
      <td>${when(i.lastSeen, "Last seen")}</td>
      <td class="imp-act">${impRowAct(i)}</td></tr>`;
    const isProposal = (i) => i.rule === "proposal";
    const proposals = fresh.filter(isProposal);
    const problems = fresh.filter((i) => !isProposal(i));
    const ideaRow = (i) => `<tr class="${i.isNew ? "fresh" : "gone"} imp-row" data-act="impopen" data-v="${esc(i.id)}">
      <td class="imp-what"><div class="imp-line">${i.unread ? `<span class="tag-new">new</span>` : ""}<a class="imp-title" href="${impLink(i.id)}">${esc(i.title)}</a></div></td>
      <td>${when(i.lastSeen, "Proposed")}</td>
      <td class="imp-act">${impRowAct(i)}</td></tr>`;
    const ideas = `<div class="scroll"><table class="tbl imp"><thead><tr><th>Proposal</th><th>Proposed</th><th></th></tr></thead><tbody>${proposals.map(ideaRow).join("")}</tbody></table></div>`;
    const everyN = S.state.cfg.everyCompleted;
    const table = (rows) => `<div class="scroll"><table class="tbl imp"><thead><tr><th>Problem</th><th>Seen</th><th>Tickets</th><th>Last</th><th></th></tr></thead><tbody>${rows.map(row).join("")}</tbody></table></div>`;
    return `<div class="head"><h1>Improvements</h1><span class="muted">The monitor's proposals, and repeated failures and blockages, from the last 30 days · open one to see what to change · new until you open it, and new again if it happens after that</span>
      ${fresh.length > 1 ? `<span class="right"><button type="button" class="btn sm" data-act="impdismiss">Dismiss all ${fresh.length}</button></span>` : ""}</div>
    <div class="reports">
      <section class="full"><h3>Proposals from the monitor</h3>${proposals.length ? ideas : `<p class="muted note">None open. The monitor writes them ${everyN === 1 ? "after each merge" : `after every ${everyN} merges`}, or when you press “Run monitor”.</p>`}</section>
      <section class="full"><h3>Repeated problems</h3>${problems.length ? table(problems) : `<p class="muted note">Nothing new. Suggestions show up here when tickets keep failing, blocking or finishing without changes.</p>`}</section>
      ${old.length ? `<section class="full"><h3><button type="button" class="linkish" data-act="impshow">${S.ui.impDismissed ? "Hide" : "Show"} dismissed (${old.length})</button></h3>${S.ui.impDismissed ? table(old) : ""}</section>` : ""}
    </div>`;
  }

  /** One improvement, laid out like a ticket: the problem, why it matters, the change to make, the tickets it hit and when. */
  function pageImprovement(id) {
    const i = (S.state.improvements ?? []).find((x) => x.id === id);
    const crumb = `<a class="crumb" href="#/improvements">Improvements</a>`;
    if (!i) return `<div class="head">${crumb}</div><p class="empty">This suggestion is gone: it is more than 30 days old.</p>`;
    // opening the page reads it: the new tag goes (here at once, on the server for next time)
    if (i.unread) {
      i.unread = false;
      post("improvements/open", { ids: [i.id] });
    }
    const label = RULE_LABEL[i.rule] ?? i.rule;
    const times = (n) => `${n} time${n === 1 ? "" : "s"}`;
    const tix = i.tickets.map((tid) => {
      const t = byId(tid);
      return t
        ? `<li>${mark(t.status, "", "sm")}<a class="ell" href="${link(tid)}">${esc(t.title)}</a><span class="mono dim">${esc(tid)}</span><span class="muted">${esc(STATUS[t.status]?.[0] ?? t.status)}</span></li>`
        : `<li>${mark("dropped", "", "sm")}<span class="dim ell">No longer in the queue</span><span class="mono dim">${esc(tid)}</span><span></span></li>`;
    });
    const occ = i.occurrences ?? [];
    const c = i.rule === "blocked" ? "#F0A25A" : "#F07A5A";
    const seen = occ.map((o) => `<li><span class="dot lg" style="--c:${c}"></span><span class="body">${o.ticket ? `${refs(o.ticket)}${o.detail ? " · " : ""}` : ""}${esc(o.detail || (o.ticket ? "" : label))}</span><time>${stamp(o.t)}</time></li>`).join("");
    return `<div class="head">${crumb}<span class="crumb-sep">›</span><span class="mid">${esc(label)}</span>
      <span class="right">${impButton(i)}</span></div>
    <div class="split"><article class="article">
      <div><h1>${esc(i.title)}</h1>
        ${i.detail && !i.title.includes(i.detail) ? `<div class="problem"><div class="ph"><span class="dot"></span><b>Latest occurrence</b><span class="grow"></span></div><div class="first">${refs(i.detail)}</div></div>` : ""}
        ${RULE_WHY[i.rule] ? `<p class="lead">${esc(RULE_WHY[i.rule])}</p>` : ""}</div>
      <section><h2>${i.rule === "proposal" ? "What the monitor proposes" : "Suggested change"}</h2><div class="imp-fix">${refs(i.suggestion)}</div></section>
      <section><h2>Tickets · ${i.tickets.length}</h2>${tix.length ? `<ul class="imp-tix">${tix.join("")}</ul>` : `<p class="muted">Not tied to a ticket.</p>`}</section>
      ${seen ? `<section><h2>Seen ${times(i.count)}${occ.length < i.count ? ` · latest ${occ.length}` : ""}</h2><ol class="timeline">${seen}</ol></section>` : ""}
    </article>
    <aside class="aside"><dl>
      <dt>Status</dt><dd>${i.isNew ? "Open" : `Dismissed ${when(i.dismissedAt, "Dismissed")}`}</dd>
      <dt>Kind</dt><dd><span class="chip">${esc(label)}</span></dd>
      ${i.rule === "proposal" ? "" : `<dt>Seen</dt><dd>${times(i.count)}</dd>`}
      <dt>Tickets</dt><dd>${i.tickets.length}</dd>
      ${i.rule === "proposal" ? `<dt>Proposed</dt><dd>${when(i.firstSeen, "Proposed")}</dd>` : `<dt>First seen</dt><dd>${when(i.firstSeen, "First seen")}</dd>
      <dt>Last seen</dt><dd>${when(i.lastSeen, "Last seen")}</dd>`}
      ${i.provider ? `<dt>Provider</dt><dd>${esc(i.provider)}</dd>` : ""}
      ${i.agents?.length ? `<dt>Agents</dt><dd class="stack">${i.agents.map(esc).join("<br>")}</dd>` : ""}
      <dt>Id</dt><dd class="stack">${esc(i.id)}</dd>
    </dl></aside></div>`;
  }

  // ------------------------------------------------------------------ settings (foundary.settings.json)

  const setKey = (f) => `set:${f.key}`;
  const shown = (v) => (v === null || v === undefined ? "" : String(v));
  const fallbackText = (f) =>
    f.type === "harnesses"
      ? (f.fallback ?? []).map((x) => x.name).join(", ") || "none"
      : f.type === "assign"
      ? f.fallback ? `${f.fallback.harness}${f.fallback.args ? ` ${f.fallback.args}` : ""}` : (f.empty ?? "none").toLowerCase()
      : f.type === "list"
      ? f.fallback?.length ? f.fallback.join(", ") : "none"
      : f.fallback === null ? (f.empty ?? "none").toLowerCase() : f.type === "bool" ? (f.fallback ? "on" : "off") : String(f.fallback);
  const nfmt = (n) => Number(n).toLocaleString("en-GB");
  /** The allowed range as the page shows it under a number field: "1–8", "min 0" or nothing. */
  const rangeText = (f) => (f.max != null ? `${nfmt(f.min ?? 0)}–${nfmt(f.max)}` : f.min != null ? `min ${nfmt(f.min)}` : "");

  /**
   * A field as it stands on the page: the draft if one was typed, else the saved value, checked against the
   * schema the same way the server will (coerceSetting). An empty field is null where the setting allows it.
   */
  function settingState(f) {
    const d = S.drafts[setKey(f)];
    // a list saves on each add or remove; its text field is only the next entry, never an unsaved change
    if (f.type === "list" || f.type === "harnesses") return { value: f.value ?? [], raw: d ?? "", error: "", changed: false };
    if (f.type === "assign") {
      // two fields, harness and args, drafted apart; a nullable slot with no harness is "same as" (null)
      const cur = f.value ?? null;
      const h = S.drafts[`${setKey(f)}#harness`] ?? cur?.harness ?? "";
      const raw = S.drafts[`${setKey(f)}#args`] ?? cur?.args ?? "";
      const value = h ? { harness: h, args: raw.trim().replace(/\s+/g, " ") } : null;
      const error = !h && !f.nullable ? "Pick a harness" : "";
      return { value, raw, error, changed: JSON.stringify(value) !== JSON.stringify(cur) };
    }
    if (f.type === "bool" || f.type === "enum") {
      const value = d === undefined ? f.value : d;
      return { value, raw: value, error: "", changed: value !== f.value };
    }
    const raw = d === undefined ? shown(f.value) : String(d);
    const s = raw.trim();
    let value = s;
    let error = "";
    if (!s) {
      value = null;
      if (!f.nullable) error = f.type === "string" ? "Enter a value" : `Must be ${rangeText(f) || "a number"}`;
    } else if (f.type === "int" || f.type === "number") {
      value = Number(s);
      const range = rangeText(f);
      if (!Number.isFinite(value)) error = `Must be ${range || "a number"}`;
      else if (f.type === "int" && !Number.isInteger(value)) error = `Must be a whole number${range ? `, ${range}` : ""}`;
      else if ((f.min != null && value < f.min) || (f.max != null && value > f.max))
        error = f.max != null ? `Must be ${range}` : `Must be at least ${nfmt(f.min)}`;
    }
    return { value, raw, error, changed: !!error || JSON.stringify(value) !== JSON.stringify(f.value ?? null) };
  }

  /** Every field's state, plus why a field is dimmed: its `when` setting (as edited) doesn't have the value it needs. */
  function settingsForm() {
    const { fields } = S.state.settings;
    const states = new Map(fields.map((f) => [f.key, settingState(f)]));
    const why = (f) => (f.when && states.get(f.when.key)?.value !== f.when.is ? f.when.why : "");
    const rows = fields.map((f) => ({ f, ...states.get(f.key), why: why(f) }));
    const changed = rows.filter((r) => r.changed);
    return { rows, changed, invalid: rows.some((r) => r.error) };
  }

  function settingControl(r) {
    const { f } = r;
    const id = `set-${f.key}`;
    if (f.type === "bool")
      return `<button type="button" id="${id}" class="switch" role="switch" aria-checked="${!!r.value}" data-act="setflip" data-v="${esc(f.key)}"><span></span></button>`;
    if (f.type === "enum")
      return `<div id="${id}" class="setseg" role="group" aria-label="${esc(f.label)}">${f.options
        .map((o) => `<button type="button" aria-pressed="${o === r.value}" data-act="setpick" data-v="${esc(f.key)}" data-o="${esc(o)}">${esc(o)}</button>`)
        .join("")}</div>`;
    if (f.type === "list") {
      const items = r.value.length
        ? `<ul class="setlist">${r.value
            .map((v, i) => `<li><code>${esc(v)}</code><button type="button" class="x" data-act="setlistdel" data-v="${esc(f.key)}" data-i="${i}" aria-label="Remove ${esc(v)}" title="Remove">×</button></li>`)
            .join("")}</ul>`
        : `<span class="range">None yet</span>`;
      return `${items}<div class="setadd"><input type="text" id="${id}" class="setin" data-draft="${setKey(f)}" data-list="${esc(f.key)}" placeholder="${esc(f.placeholder ?? "")}" value="${esc(r.raw)}" autocomplete="off" spellcheck="false">
        <button type="button" class="btn" data-act="setlistadd" data-v="${esc(f.key)}">Add</button></div>`;
    }
    const num = f.type !== "string";
    const cls = `setin${num ? " num" : ""}${r.error ? " err" : r.changed ? " changed" : ""}`;
    const input = `<input type="text" id="${id}" class="${cls}" data-draft="${setKey(f)}"${num ? ` inputmode="${f.type === "int" ? "numeric" : "decimal"}"` : ""} placeholder="${esc(f.empty ?? "")}" value="${esc(r.raw)}"${r.why ? " disabled" : ""}${r.error ? ` aria-invalid="true" aria-describedby="${id}-msg"` : ""} autocomplete="off" spellcheck="false">`;
    const note = r.error || (num ? rangeText(f) : "");
    return `${input}${note ? `<span id="${id}-msg" class="range${r.error ? " bad" : ""}">${esc(note)}</span>` : ""}`;
  }

  /** Reset link for a field whose value differs from its fallback. */
  const resetLink = (f, file) =>
    JSON.stringify(f.value) !== JSON.stringify(f.fallback)
      ? `<button type="button" class="link" data-act="setreset" data-v="${esc(f.key)}" title="Remove it from ${esc(file)}">Reset to ${esc(fallbackText(f))}</button>`
      : "";

  /** The harness list as full-width rows: name, exe, remove; then a row to add one. */
  function harnessRows(r, file) {
    const { f } = r;
    const k = setKey(f);
    const id = `set-${f.key}`;
    const rows = r.value
      .map(
        (x, i) => `<div class="hrow"><span class="hname">${esc(x.name)}</span><code title="${esc(x.exe)}">${esc(x.exe)}</code>
        <button type="button" class="x" data-act="setlistdel" data-v="${esc(f.key)}" data-i="${i}" aria-label="Remove ${esc(x.name)}" title="Remove">×</button></div>`,
      )
      .join("");
    const field = (part, ph) =>
      `<input type="text" id="${id}-${part}" class="setin" data-draft="${k}#${part}" data-harnessadd="1" placeholder="${esc(ph)}" aria-label="New harness ${part}" value="${esc(S.drafts[`${k}#${part}`] ?? "")}" autocomplete="off" spellcheck="false">`;
    return `${rows || `<div class="hrow"><span class="range">None yet</span></div>`}
      <div class="hrow add">${field("name", "Name")}${field("exe", "exe: full path or command on PATH")}<button type="button" class="btn" data-act="setharnessadd">Add</button></div>
      ${resetLink(f, file) ? `<div class="hrow foot">${resetLink(f, file)}</div>` : ""}`;
  }

  /** One assignment as a full-width row: who it is for, harness, CLI args. */
  function assignRow(r, file) {
    const { f } = r;
    const id = `set-${f.key}`;
    const names = (S.state.settings.fields.find((x) => x.type === "harnesses")?.value ?? []).map((x) => x.name);
    const h = r.value?.harness ?? "";
    const opt = (v, label, extra = "") => `<option value="${esc(v)}"${v === h ? " selected" : ""}${extra}>${esc(label)}</option>`;
    const opts = [
      f.nullable ? opt("", f.empty) : h ? "" : opt("", "Pick a harness…", " disabled"),
      ...names.map((n) => opt(n, n)),
      h && !names.includes(h) ? opt(h, `${h} (not listed)`) : "",
    ].join("");
    const cls = `setin${r.error ? " err" : r.changed ? " changed" : ""}`;
    return `<div class="hrow asg${r.changed ? " changed" : ""}">
      <div class="hlbl"><label for="${id}">${esc(f.label)}</label><span>${esc(f.help)}</span>${r.error ? `<span class="bad">${esc(r.error)}</span>` : resetLink(f, file)}</div>
      <select id="${id}" class="${cls}" data-draft="${setKey(f)}#harness" aria-label="${esc(f.label)}: harness">${opts}</select>
      <input type="text" id="${id}-args" class="${cls}" data-draft="${setKey(f)}#args" placeholder="${h ? "CLI args" : ""}" value="${esc(h ? r.raw : "")}"${h ? "" : " disabled"} aria-label="${esc(f.label)}: CLI args" autocomplete="off" spellcheck="false"></div>`;
  }

  /**
   * How well one typed word matches a setting, 0 for none: the start of a word in its label or key scores
   * highest, then anywhere in its label or key, then in its group or help, then its letters in order
   * through the label or key ("maxint" finds queue.maxInterjections).
   */
  function fuzzyWord(w, f) {
    const name = `${f.label} ${f.key}`.toLowerCase();
    const at = name.indexOf(w);
    if (at === 0 || (at > 0 && !/[a-z0-9]/.test(name[at - 1]))) return 4;
    if (at > 0) return 3;
    if (`${f.group} ${f.help ?? ""}`.toLowerCase().includes(w)) return 2;
    let i = 0;
    let gaps = 0;
    for (const c of name) {
      if (c === w[i]) i++;
      else if (i) gaps++;
      if (i === w.length) break;
    }
    return i === w.length && gaps <= w.length * 3 ? 1 : 0;
  }
  /** A setting's score for the whole search, every word having to match; 0 hides it. */
  function settingScore(f, words) {
    let total = 0;
    for (const w of words) {
      const n = fuzzyWord(w, f);
      if (!n) return 0;
      total += n;
    }
    return total;
  }

  function pageSettings() {
    const { file } = S.state.settings;
    const form = settingsForm();
    const q = S.ui.setq.trim();
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const scores = new Map(form.rows.map((r) => [r.f.key, words.length ? settingScore(r.f, words) : 1]));
    // an unsaved change stays listed whatever the search, so the save bar never counts a row you can't see
    const visible = form.rows.filter((r) => scores.get(r.f.key) || r.changed);
    const groups = [...new Set(visible.map((r) => r.f.group))];
    const gid = (g) => `set-group-${g.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
    const row = (r) => {
      const { f } = r;
      if (f.type === "harnesses") return harnessRows(r, file);
      if (f.type === "assign") return assignRow(r, file);
      const custom = JSON.stringify(f.value) !== JSON.stringify(f.fallback);
      return `<div class="setrow${r.changed ? " changed" : ""}${r.why ? " off" : ""}">
        <div class="setlbl"><label for="set-${esc(f.key)}">${esc(f.label)}</label>
          ${f.help ? `<p class="help">${esc(f.help)}</p>` : ""}${r.why ? `<p class="why">${esc(r.why)}</p>` : ""}
          <div class="setkey"><span>${esc(f.key)}</span>${custom ? `<button type="button" class="link" data-act="setreset" data-v="${esc(f.key)}" title="Remove it from ${esc(file)}">Reset to ${esc(fallbackText(f))}</button>` : ""}</div></div>
        <div class="ctl">${settingControl(r)}</div></div>`;
    };
    const n = form.changed.length;
    return `<div class="head"><h1>Settings</h1><span class="mono muted">${esc(file)}</span></div>
    <form data-submit="settings" class="settings" novalidate><div class="inner">
      <div class="intro"><h2>Factory settings</h2>
        <p>Changes apply from the loop’s next pass. Agents already running finish with the old values.</p>
        <div class="setsearch"><input type="search" id="set-q" placeholder="Search settings…" value="${esc(S.ui.setq)}" aria-label="Search settings" autocomplete="off" spellcheck="false">
          ${q ? `<span class="muted">${visible.length} of ${form.rows.length}</span>` : ""}</div>
        <nav aria-label="Setting groups">${groups.map((g) => `<button type="button" data-act="setjump" data-v="${gid(g)}">${esc(g)}</button>`).join("")}</nav></div>
      ${
        groups
          .map((g) => {
            const rows = visible.filter((r) => r.f.group === g);
            if (q) rows.sort((a, b) => scores.get(b.f.key) - scores.get(a.f.key));
            const help = S.state.settings.groupHelp?.[g];
            return `<section id="${gid(g)}"><h3>${esc(g)}</h3>${help ? `<p class="setdesc">${esc(help)}</p>` : ""}<div class="setcard">${rows.map(row).join("")}</div></section>`;
          })
          .join("") || `<p class="empty">No settings match “${esc(q)}”.</p>`
      }
      </div>
      ${
        n
          ? `<div class="setbar"><div><span class="dot"></span><span>${n} unsaved change${n === 1 ? "" : "s"}</span>
        ${form.invalid ? `<span class="bad">Fix the highlighted value first</span>` : ""}
        <span class="btns"><button type="button" class="btn" data-act="setdiscard">Discard</button>
        <button type="submit" class="btn primary"${form.invalid ? " disabled" : ""}>Save changes <span class="k">${mod}↵</span></button></span></div></div>`
          : ""
      }
    </form>`;
  }

  /** Save a list setting with the text typed in its field added (the server turns it into a rule). */
  async function addListEntry(key) {
    const f = S.state.settings.fields.find((x) => x.key === key);
    const text = (S.drafts[`set:${key}`] ?? "").trim();
    if (!f || !text) return;
    if (await saveSettings({ [key]: [...(f.value ?? []), text] })) toast(`Added ${S.state.settings.fields.find((x) => x.key === key)?.value.at(-1) ?? text}`);
  }

  /** Save the harness list with the name and exe typed under it added. */
  async function addHarness() {
    const f = S.state.settings.fields.find((x) => x.type === "harnesses");
    if (!f) return;
    const name = (S.drafts[`set:${f.key}#name`] ?? "").trim();
    const exe = (S.drafts[`set:${f.key}#exe`] ?? "").trim();
    if (!name || !exe) return toast("Give the harness a name and an exe", { error: true });
    if (await saveSettings({ [f.key]: [...(f.value ?? []), { name, exe }] })) toast(`Added ${name}`);
  }

  async function saveSettings(values) {
    const r = await post("settings", { values });
    if (!r) return false;
    for (const k of Object.keys(values)) for (const d of Object.keys(S.drafts)) if (d === `set:${k}` || d.startsWith(`set:${k}#`)) delete S.drafts[d];
    S.state.settings = r.settings;
    render();
    return true;
  }

  // ------------------------------------------------------------------ start (discovery and setup)

  /** The top-left name and logo (ui.appName, ui.appImage): the image, or the name's first letter without one. */
  function brand() {
    const name = String(S.state.cfg.appName || "factory");
    const logo = S.state.cfg.appImage
      ? `<img class="logo img" src="${esc(S.state.cfg.appImage)}" alt="">`
      : `<span class="logo">${esc([...name.trim()][0]?.toUpperCase() ?? "")}</span>`;
    return `<div class="brand">${logo}<b>${esc(name)}</b></div>`;
  }

  function openStart(mode) {
    S.ui.startMode = mode;
    go("#/start");
  }

  function startModes() {
    return `<div class="mode" role="group" aria-label="Mode">${[["discovery", "Explore an idea"], ["discover", "Discover repo"], ["setup", "Setup"]]
      .map(([k, l]) => `<button type="button" aria-pressed="${S.ui.startMode === k}" data-act="startmode" data-v="${k}">${l}</button>`)
      .join("")}</div>`;
  }

  /** Run the discover agent on this repo: nothing to type, but say what it does before it starts. */
  function pageDiscover() {
    const st = S.state;
    const d = st.discovery;
    const start = { none: "Start discover", partial: d.done ? "Continue discover" : "Start discover", done: "Run it again" }[d.state];
    const note = { none: "Not run yet", partial: `${d.done} of ${d.total} steps done. Continues from the first open one`, done: "Done. Running it again starts from the first step" }[d.state];
    const blocked = !st.cfg.configured ? "Run `bun foundary init` first: there is no foundary.config.js" : st.discovering ? "Discover is running" : st.loop.state !== "stopped" || st.loop.cycle ? "Stop the loop first: discover edits the checkout it merges into" : "";
    return `<div class="start">${brand()}
      <main><div class="inner">
        <h1>Discover this repo</h1>
        ${startModes()}
        <form data-submit="discover"><div class="about">Reads the docs and the code, then writes the roadmap, the atlas, the shared ticket context and the code standards, and tunes foundary.config.js. It works in your checkout, so commit first. It can take a while and starts several agents. If it is interrupted, run it again to continue.${
          d.steps.length ? `<ul class="checks">${d.steps.map((s) => `<li class="${s.done ? "on" : ""}"><span aria-hidden="true">${s.done ? "✓" : "○"}</span>${esc(s.title)}${s.done ? '<span class="sr"> (done)</span>' : ""}</li>`).join("")}</ul>` : ""
        }</div>
          <div class="foot"><span>${esc(blocked || note)}</span>
          <button type="submit" class="btn primary"${blocked ? " disabled" : ""}>${st.discovering ? "Discover running…" : start}</button></div></form>
        <p class="skip"><a href="#/live">${st.discovering ? "Watch it on the Live page" : "Back to the dashboard"}</a></p>
      </div></main></div>`;
  }

  function pageStart() {
    if (S.ui.startMode === "discover") return pageDiscover();
    const disc = S.ui.startMode === "discovery";
    const setupBlocked = !disc && S.state.cfg.configured;
    return `<div class="start">${brand()}
      <main><div class="inner">
        <h1>${disc ? "What should we explore?" : "Set up the factory"}</h1>
        ${startModes()}
        <form data-submit="start"><label><span class="sr">Initial prompt</span>
          <textarea rows="5" id="start-prompt" data-draft="start:${S.ui.startMode}" data-enter="submit" placeholder="${disc ? "Describe the idea, problem or area of the app to look into…" : "Describe the repo, how it is built and tested, and how you want work merged…"}"${setupBlocked ? " disabled" : ""}>${esc(S.drafts[`start:${S.ui.startMode}`] ?? "")}</textarea></label>
          <div class="foot"><span>${disc ? "Goes to triage as a feature: the foreman explores the code and splits it into tickets" : setupBlocked ? "This repo is already set up: foundary.config.js exists" : "The setup agent writes foundary.config.js for you to review"}</span>
          <button type="submit" class="btn primary"${setupBlocked ? " disabled" : ""}>${disc ? "Explore idea" : "Start setup"} <span class="k">${mod}↵</span></button></div></form>
        ${!untouched() ? `<p class="skip"><a href="#/live">Back to the dashboard</a></p>` : ""}
      </div></main></div>`;
  }

  // ------------------------------------------------------------------ scribe chat

  async function loadChat(id) {
    try {
      const res = await fetch(`/api/chat/${encodeURIComponent(id)}`);
      const data = await res.json();
      if (S.route.page !== "scribe" || S.route.id !== id) return;
      S.chat = res.ok ? data : { id, error: data.error ?? "could not load the chat" };
    } catch (e) {
      S.chat = { id, error: e.message };
    }
    render();
  }

  /** A small, safe markdown: escaped first, then fences, headings, lists, quotes, bold and inline code. */
  function md(text) {
    const inline = (s) =>
      esc(s)
        .replace(/`([^`\n]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
        .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1<i>$2</i>")
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
        .replace(/(^|[\s(])(t-[a-z0-9]+)\b/g, (m, pre, id) => (byId(id) ? `${pre}<a class="tref" href="${link(id)}">${id}</a>` : m));
    const out = [];
    const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
    for (let i = 0; i < lines.length; ) {
      const l = lines[i];
      const fence = l.match(/^\s*```\s*([\w+-]*)/);
      if (fence) {
        const body = [];
        for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) body.push(lines[i]);
        i++;
        out.push(`<pre class="code">${fence[1] ? `<span class="lang">${esc(fence[1])}</span>` : ""}<code>${esc(body.join("\n"))}</code></pre>`);
        continue;
      }
      const h = l.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        out.push(`<h${Math.min(4, h[1].length + 1)}>${inline(h[2])}</h${Math.min(4, h[1].length + 1)}>`);
        i++;
        continue;
      }
      if (/^\s*([-*•]|\d+[.)])\s+/.test(l)) {
        const ordered = /^\s*\d/.test(l);
        const items = [];
        for (; i < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i]); i++) {
          const deep = /^\s{2,}/.test(lines[i]);
          items.push(`<li${deep ? ' class="deep"' : ""}>${inline(lines[i].replace(/^\s*([-*•]|\d+[.)])\s+/, ""))}</li>`);
        }
        out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
        continue;
      }
      if (/^\s*>/.test(l)) {
        const q = [];
        for (; i < lines.length && /^\s*>/.test(lines[i]); i++) q.push(lines[i].replace(/^\s*>\s?/, ""));
        out.push(`<blockquote>${inline(q.join(" "))}</blockquote>`);
        continue;
      }
      if (/^\s*(---+|\*\*\*+)\s*$/.test(l)) {
        out.push("<hr>");
        i++;
        continue;
      }
      if (!l.trim()) {
        i++;
        continue;
      }
      const para = [];
      for (; i < lines.length && lines[i].trim() && !/^\s*(```|#{1,6}\s|[-*•]\s|\d+[.)]\s|>)/.test(lines[i]); i++) para.push(lines[i]);
      out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    }
    return out.join("");
  }

  const atlasName = (f) => f.replace(/^\.(?:agents|claude)\/atlas\//, "").replace(/\.md$/, "");
  const faqName = (f) => f.replace(/^docs\/faqs\//, "").replace(/\.md$/, "");

  /** Where an answer came from: the cache, what the scribe already knew, or what it had to learn. */
  function provenance(m) {
    const a = m.meta ?? {};
    const list = (xs, name) => xs.map((x) => `<code>${esc(name(x))}</code>`).join(", ");
    let badge;
    let detail;
    if (a.source === "cache") {
      badge = `<span class="prov known">Known · cached answer</span>`;
      detail = `Answered instantly from the answer cache${a.similarTo && a.similarTo !== "" ? ` (matched “${esc(short(a.similarTo, 90))}”)` : ""}; atlas pages ${list(a.pages ?? [], (x) => x)} checked fresh. No agent ran.`;
    } else if (a.source === "known") {
      badge = `<span class="prov known">Known · from the atlas</span>`;
      detail = a.pages?.length ? `The scribe answered from what it already had: ${list(a.pages, (x) => x)}. Nothing new was written.` : "The scribe answered from what it already had. Nothing new was written.";
    } else if (a.source === "learned") {
      badge = `<span class="prov learned">Learned · ${a.atlasChanged?.length ? "added to the atlas" : "added to the FAQ"}</span>`;
      const parts = [];
      if (a.atlasChanged?.length) parts.push(`atlas ${list(a.atlasChanged, atlasName)}`);
      if (a.faqChanged?.length) parts.push(`FAQ ${list(a.faqChanged, faqName)}`);
      detail = `The scribe had to work this out and wrote it down: ${parts.join(" and ")}. Next time it’s known.`;
    } else return "";
    const conf = a.confidence && a.confidence !== "answered" ? `<span class="prov unsure" title="The scribe’s own confidence in this answer">${esc(a.confidence)}</span>` : "";
    const facts = [a.durationMs ? dur(a.durationMs) : "", a.costUsd ? money(a.costUsd) : ""].filter(Boolean).join(" · ");
    return `<div class="prov-row">${badge}${conf}${facts ? `<span class="mono dim">${facts}</span>` : ""}</div><p class="prov-detail">${detail}</p>`;
  }

  function chatMessage(m) {
    if (m.role === "you") return `<div class="msg you"><div class="bubble">${esc(m.text)}</div></div>`;
    if (m.pending) {
      const run = (S.state.runs ?? []).find((r) => r.active && r.role === "scribe");
      // the scribe's lock was taken before this question: another job (a docs ticket, an agent's question) has it
      const waiting = !run && S.state.scribe && Date.parse(S.state.scribe.busySince) < Date.parse(m.t);
      return `<div class="msg scribe"><div class="who"><span class="logo sc">S</span>Scribe</div>
        <div class="thinking"><span class="spin"></span> ${waiting ? "Waiting for the scribe to finish another job" : "Looking it up"} · <span class="mono" data-since="${esc(m.t)}">${dur(Date.now() - Date.parse(m.t))}</span></div>
        ${run ? `<ol class="steps chat-steps" data-steps="${esc(run.id)}">${stepsHtml(run, 5)}</ol>` : ""}</div>`;
    }
    if (m.error)
      return `<div class="msg scribe"><div class="who"><span class="logo sc">S</span>Scribe</div><p class="bad">${esc(m.error)}</p></div>`;
    return `<div class="msg scribe"><div class="who"><span class="logo sc">S</span>Scribe</div>${provenance(m)}<div class="md">${md(m.text)}</div></div>`;
  }

  const SUGGESTIONS = [
    "Where does the app start, and what runs first?",
    "What are the main subsystems and how do they talk to each other?",
    "How are the tests organised and run?",
    "What conventions should new code follow here?",
  ];

  function pageScribe() {
    const st = S.state;
    const id = S.route.id;
    const c = id && S.chat?.id === id ? S.chat : null;
    const chats = st.chats ?? [];
    const busy = !!c?.messages?.at(-1)?.pending;
    const draftKey = `ask:${id ?? "new"}`;
    let body;
    if (!id) {
      body = `<div class="chat-hero"><span class="logo sc big">S</span><h2>Ask the scribe</h2>
        <p class="muted">How the code works, where things live, why it’s built that way. Each answer says whether it was already known or the scribe had to learn it, and what it learned goes into the atlas.</p>
        <div class="suggest">${SUGGESTIONS.map((q) => `<button type="button" class="chipctl" data-act="chat-suggest" data-v="${esc(q)}">${esc(q)}</button>`).join("")}</div></div>`;
    } else if (!c) body = `<p class="empty"><span class="spin"></span> Loading…</p>`;
    else if (c.error) body = `<p class="empty bad">${esc(c.error)} · <a href="#/scribe">start a new chat</a></p>`;
    else body = c.messages.map(chatMessage).join("");
    return `<div class="head"><h1>Scribe</h1><span class="muted">${st.scribe ? "busy" : "idle"} · answers from the atlas, the FAQ and the code</span>
        <span class="right"><a class="btn sm" href="#/scribe">New chat</a></span></div>
      <div class="chat-wrap">
        <aside class="chat-list" aria-label="Chats">${
          chats.length
            ? chats
                .map(
                  (ch) =>
                    `<div class="chat-item${ch.id === id ? " on" : ""}"><a href="#/scribe/${ch.id}" title="${esc(ch.title)}"><span class="ell">${ch.pending ? `<span class="spin"></span> ` : ""}${esc(ch.title)}</span><span class="dim">${ago(ch.updatedAt)}</span></a>
                    <button type="button" class="x" data-act="chat-delete" data-id="${ch.id}" title="Delete this chat" aria-label="Delete ${esc(ch.title)}"${ch.pending ? " disabled" : ""}>${ICON.x}</button></div>`,
                )
                .join("")
            : `<p class="dim pad">No chats yet.</p>`
        }</aside>
        <section class="chat">
          <div class="chat-log" id="chat-log"><div class="chat-inner">${body}</div></div>
          <form class="composer" data-submit="ask"${id ? ` data-id="${esc(id)}"` : ""}>
            <div class="cbox"><label class="sr" for="chat-q">Your question</label>
              <textarea id="chat-q" rows="1" data-draft="${esc(draftKey)}" placeholder="${busy ? "The scribe is answering…" : c ? "Ask a follow-up…" : "Ask the scribe about the codebase…"}">${esc(S.drafts[draftKey] ?? "")}</textarea>
              <button type="submit" class="send" aria-label="Send"${busy ? " disabled" : ""}>${svg('<path d="M12 19V5M6 11l6-6 6 6"/>')}</button></div>
            <p class="hint">Enter to send · Shift+Enter for a new line · follow-ups carry this chat’s recent answers</p>
          </form>
        </section>
      </div>`;
  }

  function growChatBox(el = document.getElementById("chat-q")) {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }

  async function askScribe(text) {
    const id = S.route.id;
    const key = `ask:${id ?? "new"}`;
    const r = await post("scribe/ask", { chat: id, text });
    if (!r) return;
    delete S.drafts[key];
    S.ui.chatStick = true;
    if (!id) {
      S.chat = null;
      go(`#/scribe/${r.chat}`);
    } else loadChat(id);
  }

  // ------------------------------------------------------------------ render

  const PAGES = { improvements: pageImprovements, live: pageLive, backlog: pageBacklog, triage: pageTriage, review: pageReview, blocked: pageBlocked, ticket: pageTicket, board: pageBoard, done: pageDone, graph: pageGraph, roadmap: pageRoadmap, reports: pageReports, settings: pageSettings, scribe: pageScribe };

  function render() {
    if (!S.state) return;
    if (S.drag || S.pan) {
      S.renderQueued = true; // never rebuild the list (or the graph) under a drag
      return;
    }
    const focus = document.activeElement?.closest?.("#app") ? document.activeElement : null;
    const key = focus?.id || null;
    const sel = focus && "selectionStart" in focus ? [focus.selectionStart, focus.selectionEnd] : null;
    const log = document.getElementById("chat-log");
    const chatAt = log ? { top: log.scrollTop, bottom: log.scrollHeight - log.scrollTop - log.clientHeight < 60 } : null;
    const logs = [...document.querySelectorAll(".steps.full")].map((el) => [el.dataset.steps, el.scrollTop, el.scrollHeight - el.scrollTop - el.clientHeight < 40]);

    $app.innerHTML = S.route.page === "start" ? pageStart() : `<div class="shell">${sidebar()}<div class="main${S.route.page === "scribe" ? " fixed" : ""}">${loopbar()}${PAGES[S.route.page]()}</div></div>`;
    document.title = S.route.page === "ticket" && S.detail?.ticket ? `${S.detail.ticket.title} · factory` : `factory · ${S.state.repo}`;

    if (key) {
      const el = document.getElementById(key);
      if (el) {
        el.focus();
        if (sel && el.setSelectionRange) el.setSelectionRange(sel[0], sel[1]);
      }
    }
    for (const el of document.querySelectorAll(".steps.full")) {
      const was = logs.find((l) => l[0] === el.dataset.steps);
      el.scrollTop = !was || was[2] ? el.scrollHeight : was[1];
    }
    const chatLog = document.getElementById("chat-log");
    if (chatLog) {
      chatLog.scrollTop = S.ui.chatStick || !chatAt || chatAt.bottom ? chatLog.scrollHeight : chatAt.top;
      if (S.ui.chatStick && S.chat?.id === S.route.id) S.ui.chatStick = false;
      growChatBox();
    }
    if (S.route.page === "graph" && !S.ui.graph.fitted) {
      if (S.ui.graphFocus) graphCentre(S.ui.graphFocus);
      else graphFit();
    }
    if (S.route.page === "graph" && S.ui.graphPin) graphHighlight(S.ui.graphFocus); // survives live re-renders
    paintBusy();
  }

  setInterval(() => {
    for (const el of document.querySelectorAll("[data-since]")) el.textContent = dur(Date.now() - Date.parse(el.dataset.since));
  }, 1000);
  setInterval(() => {
    for (const el of document.querySelectorAll("[data-ago]")) el.textContent = ago(el.dataset.ago);
  }, 30000);

  // ------------------------------------------------------------------ sidebar ticket search

  /** Tickets whose id, title, area or kind holds every typed word; an exact id first, then most recently changed. */
  function searchHits() {
    const q = S.ui.search.q.trim().toLowerCase();
    if (!q) return [];
    const words = q.split(/\s+/);
    return tickets()
      .filter((t) => {
        const hay = `${t.id} ${t.title} ${[t.area ?? ""].flat().join(" ")} ${t.kind ?? ""}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .sort((a, b) => (b.id.toLowerCase() === q) - (a.id.toLowerCase() === q) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
      .slice(0, 12);
  }

  function searchResults() {
    const s = S.ui.search;
    const q = s.q.trim();
    if (!q) return `<div id="side-results" hidden></div>`;
    const hits = searchHits();
    s.sel = Math.max(0, Math.min(s.sel, hits.length - 1));
    const rows = hits
      .map((t, i) => {
        const cta = (act, label, title) => `<button type="button" class="btn sm" data-act="${act}" data-id="${t.id}" title="${title}">${label}</button>`;
        const ctas = [
          cta("search-open", "Ticket", "Open the ticket"),
          cta("search-graph", "Graph", "Show it on the graph"),
          cta("search-note", "Note", "Add a note for the worker"),
          ["open", "triage"].includes(t.status) ? cta("search-prio", "Priority", "Set its priority") : "",
          t.status === "open" ? cta("search-top", "To top", "Move it to the top of the backlog") : "",
        ].join("");
        return `<div class="sr-hit${i === s.sel ? " on" : ""}" role="option" aria-selected="${i === s.sel}">
          <a class="sr-head" href="${link(t.id)}" data-act="search-open" data-id="${t.id}">${mark(t.status)}<span class="mono dim">${esc(t.id)}</span><span class="ell">${esc(t.title)}</span>${hchip(t)}<span class="note">${esc(STATUS[t.status]?.[0] ?? t.status)}</span></a>
          <div class="sr-cta">${ctas}</div></div>`;
      })
      .join("");
    return `<div id="side-results" class="sr-panel" role="listbox" aria-label="Matching tickets">${rows || `<div class="sr-empty">No tickets match “${esc(q)}”.</div>`}<div class="sr-foot">↑↓ select · Enter open · ⇧Enter graph · Esc clear</div></div>`;
  }

  /** Repaint only the results, so typing doesn't rebuild the page. */
  function refreshSearch() {
    const el = document.getElementById("side-results");
    if (el) el.outerHTML = searchResults();
    document.querySelector(".sr-hit.on")?.scrollIntoView({ block: "nearest" });
  }

  function clearSearch() {
    S.ui.search = { q: "", sel: 0 };
    const input = document.getElementById("side-q");
    if (input) {
      input.value = "";
      input.blur();
    }
    refreshSearch();
  }

  // ------------------------------------------------------------------ modals: command menu, new ticket

  const contextTicket = () => (S.route.page === "ticket" ? byId(S.route.id) : S.hover ? byId(S.hover) : null);

  function commands(m) {
    const t = byId(m.ctx);
    const L = S.state.loop;
    const open = t?.status === "open";
    const out = [];
    if (m.mode === "priority") return [3, 2, 1, 0].map((p) => ({ group: "Set priority", icon: "↑", label: `P${p} · ${PRIO[p]}`, note: p === t.priority ? "current" : "", run: () => post(`tickets/${t.id}/priority`, { priority: p }) }));
    if (t) {
      const live = ["open", "triage"].includes(t.status);
      out.push({ group: "Ticket", icon: "↑", label: "Set priority…", keys: ["P"], off: !live, run: () => ({ mode: "priority" }) });
      out.push({ group: "Ticket", icon: "⇡", label: "Move to top of backlog", keys: ["⇧", "T"], off: !open, run: () => post(`tickets/${t.id}/move`, {}) });
      out.push({ group: "Ticket", icon: "#", label: "Move to position…", keys: ["⇧", "M"], off: !open, run: () => ({ mode: "position" }) });
      out.push({ group: "Ticket", icon: "✎", label: "Add note", keys: ["N"], run: () => ({ mode: "note" }) });
      if (S.route.page !== "ticket") out.push({ group: "Ticket", icon: "→", label: "Open ticket", run: () => go(link(t.id)) });
      out.push({ group: "Ticket", icon: "×", label: "Drop ticket", off: !["open", "triage", "blocked", "failed", "review"].includes(t.status), run: () => dropTicket(t.id) });
    }
    out.push({ group: "Loop", icon: "‖", label: L.paused ? "Resume the loop" : "Pause the loop", note: L.paused ? "" : "no new work starts", off: L.state === "stopped" && !L.paused, run: () => post(L.paused ? "loop/resume" : "loop/pause") });
    out.push({ group: "Loop", icon: "■", label: "Stop after current tickets", off: L.state === "stopped" || L.state === "stopping", run: () => post("loop/stop") });
    out.push({ group: "Loop", icon: "↻", label: "Run one cycle", note: L.paused ? "resume first" : L.state === "stopped" ? "" : "unavailable while running", off: L.state !== "stopped" || L.cycle || L.paused, run: () => post("loop/cycle") });
    out.push({ group: "Loop", icon: "◎", label: "Run monitor", note: "review gate failures and repeated questions now", off: L.monitor, run: () => post("loop/monitor") });
    out.push({ group: "Create", icon: "+", label: "New ticket", keys: ["C"], run: () => ({ modal: newTicketModal() }) });
    out.push({ group: "Create", icon: "◇", label: "Explore an idea…", run: () => openStart("discovery") });
    out.push({ group: "Loop", icon: "◇", label: "Discover this repo…", note: S.state.discovering ? "already running" : { none: "map it and fill the atlas", partial: `${S.state.discovery.done} of ${S.state.discovery.total} steps done`, done: "already done" }[S.state.discovery.state], off: S.state.discovering, run: () => openStart("discover") });
    out.push({ group: "Create", icon: "⇣", label: "Import next roadmap item", off: !S.state.roadmap.rows.some((r) => r.state === "queued"), run: importNext });
    for (const [id, label] of [["live", "Live"], ["backlog", "Backlog"], ["triage", "Triage"], ["review", "Review"], ["blocked", "Blocked"], ["board", "Board"], ["done", "Done"], ["graph", "Graph"], ["roadmap", "Roadmap"], ["reports", "Reports"], ["improvements", "Improvements"]])
      out.push({ group: "Go to", icon: "→", label, run: () => go(`#/${id}`) });
    const q = m.q.trim().toLowerCase();
    if (!q) return out;
    const hits = out.filter((c) => c.label.toLowerCase().includes(q));
    const found = tickets()
      .filter((x) => x.title.toLowerCase().includes(q) || x.id.includes(q))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 8)
      .map((x) => ({ group: "Tickets", mark: mark(x.status), label: x.title, note: STATUS[x.status]?.[0], run: () => go(link(x.id)) }));
    return [...hits, ...found];
  }

  function go(hash) {
    if (location.hash === hash) route();
    else location.hash = hash;
  }

  function renderModal() {
    const m = S.modal;
    if (!m) {
      $modal.innerHTML = "";
      return;
    }
    if (m.type === "cmd") {
      const t = byId(m.ctx);
      const typed = m.mode === "position" || m.mode === "note";
      const items = typed ? [] : commands(m);
      m.items = items;
      m.sel = Math.max(0, Math.min(m.sel, items.length - 1));
      if (items[m.sel]?.off) m.sel = Math.max(0, items.findIndex((c) => !c.off));
      let group = null;
      const listHtml = items
        .map((c, i) => {
          const head = c.group !== group ? `<div class="cmd-group">${esc((group = c.group))}</div>` : "";
          return `${head}<button type="button" class="cmd${i === m.sel ? " on" : ""}" data-act="cmdrun" data-v="${i}"${c.off ? " disabled" : ""}><span class="ic">${c.mark ?? esc(c.icon)}</span><span class="ell">${esc(c.label)}</span>${
            c.keys ? `<span class="keys">${c.keys.map((k) => `<span class="kbd">${k}</span>`).join("")}</span>` : c.note ? `<span class="note">${esc(c.note)}</span>` : ""
          }</button>`;
        })
        .join("");
      const ph = { position: `Position, 1 to ${S.state.backlog.length}. Enter to move`, note: "Type a note for the worker. Enter to add", priority: "Choose a priority" }[m.mode] ?? "Type a command or search tickets";
      $modal.innerHTML = `<div class="scrim" data-act="close-scrim"><section class="sheet" aria-label="Command menu" role="dialog" aria-modal="true">
        ${t ? `<span class="ctxchip ell">${esc(t.id)} · ${esc(short(t.title, 48))}</span>` : ""}
        <label class="cmd-in"><span class="sr">Command</span><input type="text" id="cmd-q" autocomplete="off" spellcheck="false" placeholder="${esc(ph)}" value="${esc(m.q)}"></label>
        <div class="cmd-list">${typed ? `<div class="cmd-group">${m.mode === "note" ? "Add note" : "Move to position"} · Esc to go back</div>` : listHtml || `<div class="cmd-group">Nothing matches.</div>`}</div></section></div>`;
      const input = document.getElementById("cmd-q");
      input.focus();
      input.setSelectionRange(m.q.length, m.q.length);
      $modal.querySelector(".cmd.on")?.scrollIntoView({ block: "nearest" });
    } else if (m.type === "confirm") {
      $modal.innerHTML = `<div class="scrim center" data-act="close-scrim"><section class="sheet confirm" role="alertdialog" aria-modal="true" aria-labelledby="cf-title" aria-describedby="cf-body">
        <h2 id="cf-title">${esc(m.title)}</h2>
        ${m.body ? `<p id="cf-body">${esc(m.body)}</p>` : ""}
        <div class="cf-foot"><button type="button" class="btn" data-act="close">${esc(m.cancel)}</button>
          <button type="button" class="btn ${m.danger ? "danger" : "primary"}" data-act="confirm-ok" id="cf-ok">${esc(m.ok)} <span class="k">↵</span></button></div></section></div>`;
      document.getElementById("cf-ok").focus();
    } else if (m.type === "shots") {
      $modal.innerHTML = shotsModalHtml(m);
    } else if (m.type === "new") {
      const triage = m.kind === "feature" && !m.acceptance.some((a) => a.trim());
      $modal.innerHTML = `<div class="scrim" data-act="close-scrim"><section class="sheet wide" aria-label="New ticket" role="dialog" aria-modal="true">
        <div class="nt-head"><span class="logo">F</span>factory <span class="crumb-sep">›</span> ${m.followUp ? `Follow-up to <span class="mono">${esc(m.followUp)}</span>` : "New ticket"}
          <button type="button" class="ibtn grow" data-act="close" aria-label="Close">${ICON.x}</button></div>
        <form class="nt" data-submit="create">
          <label><span class="sr">Title</span><input class="title" type="text" id="nt-title" data-nt="title" placeholder="Ticket title" value="${esc(m.title)}" autocomplete="off"></label>
          <label class="nt-field"><span class="nt-label">Description</span><textarea class="desc" rows="6" data-nt="notes" placeholder="What's wrong or what you want, and any detail the worker needs…">${esc(m.notes)}</textarea></label>
          <div class="nt-label">Images</div>
          <div id="nt-imgs">${newImagesHtml(m)}</div>
          <input type="file" id="nt-attach-input" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
          <div class="muted" style="font-size:12px;margin-top:4px">Acceptance criteria</div>
          <ul class="acc">${m.acceptance.map((a, i) => `<li><span class="box"></span><input type="text" data-nt="acc" data-i="${i}" aria-label="Outcome ${i + 1}" placeholder="${i === m.acceptance.length - 1 ? (i ? "Add another…" : "An outcome someone could check…") : ""}" value="${esc(a)}">${i < m.acceptance.length - 1 ? `<button type="button" class="ibtn" data-act="nt-unacc" data-v="${i}" aria-label="Remove outcome ${i + 1}" title="Remove">${ICON.x}</button>` : ""}</li>`).join("")}</ul>
          <div class="chips">
            <span class="chipctl" id="nt-status">${mark(triage ? "triage" : "open", "#1C1C20", "sm")}${triage ? "Triage" : "Open"}</span>
            <label class="chipctl">${bars(m.priority)}<span class="sr">Priority</span><select data-nt="priority">${[3, 2, 1, 0].map((p) => `<option value="${p}"${p === m.priority ? " selected" : ""}>${PRIO[p]}</option>`).join("")}</select></label>
            <label class="chipctl"><span class="sr">Kind</span><select data-nt="kind">${KINDS.map((k) => `<option${k === m.kind ? " selected" : ""}>${k}</option>`).join("")}</select></label>
            <label class="chipctl"><span class="sr">Area</span><input type="text" data-nt="area" placeholder="src/area, test/area" value="${esc(m.area)}"></label>
            <label class="chipctl dashed"><span class="sr">Atlas pages</span><input type="text" data-nt="atlas" placeholder="+ Atlas page" value="${esc(m.atlas)}"></label>
          </div></form>
        <div class="nt-foot"><span id="nt-hint">${esc(placeHint(m))}</span>
          <button type="button" class="btn primary grow" data-act="create">Create ticket <span class="k">${mod}↵</span></button></div></section></div>`;
      document.getElementById("nt-title").focus();
    }
    paintBusy();
  }

  const newTicketModal = () => ({ type: "new", title: "", notes: "", acceptance: [""], priority: 3, kind: "feature", area: "", atlas: "", images: [] });

  /** Images waiting in the new-ticket modal (data: URLs); they upload once the ticket exists. */
  function newImagesHtml(m) {
    const zone = `<button type="button" class="dropzone${m.images.length ? " tile" : ""}" data-act="nt-attach"><b>Paste or drop images</b><span>${mod === "⌘" ? "⌘V" : "Ctrl+V"} anywhere in this window · click to choose files</span></button>`;
    if (!m.images.length) return zone;
    return `<div class="thumbs">${m.images
      .map(
        (im, i) => `<figure class="thumb"><img src="${im.data}" alt="${esc(im.name)}">
          <figcaption><span class="ell">${esc(im.name)}</span><button type="button" class="ibtn" data-act="nt-unimage" data-v="${i}" aria-label="Remove ${esc(im.name)}" title="Remove">${ICON.x}</button></figcaption></figure>`,
      )
      .join("")}${zone}</div>`;
  }
  const paintNewImages = () => {
    const box = document.getElementById("nt-imgs");
    if (box && S.modal?.type === "new") box.innerHTML = newImagesHtml(S.modal);
  };
  const readDataUrl = (f) =>
    new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(r.error);
      r.readAsDataURL(f);
    }).catch(() => null);
  /** Hold images in the open new-ticket modal until it is submitted. */
  async function addNewImages(files) {
    const m = S.modal;
    const imgs = [...files].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (!imgs.length) return toast("Only PNG, JPEG, GIF and WebP images can be attached", { error: true });
    for (const f of imgs) {
      const data = await readDataUrl(f);
      if (data && S.modal === m) m.images.push({ name: f.name || "pasted image", data });
    }
    paintNewImages();
  }
  /** A new ticket for a problem found in merged work: same area, a note that links back (which also links them on the graph). */
  const followUpModal = (t) => ({
    ...newTicketModal(),
    kind: "bug",
    area: t.area.join(", "),
    atlas: (t.atlas ?? []).join(", "),
    notes: `Follow-up to ${t.id} (${t.title}), which is merged. What's wrong: `,
    followUp: t.id,
  });

  /** Where the ordering rule will put a new ticket: before the first placed ticket with a lower priority. */
  function placeHint(m) {
    if (m.kind === "feature" && !m.acceptance.some((a) => a.trim())) return "Goes to triage: the foreman splits it into tickets";
    const placed = S.state.backlog.filter((b) => !b.auto).map((b) => byId(b.id)).filter(Boolean);
    const anchor = placed.find((t) => t.priority < m.priority);
    if (anchor) return `Slots in before “${short(anchor.title, 36)}”, the first P${anchor.priority} in the backlog`;
    return S.state.backlog.length ? "Slots in by priority, after the tickets you placed" : "Will be first in the backlog";
  }

  function shotStep(dir) {
    const m = S.modal;
    if (m?.type !== "shots") return;
    m.i = (m.i + dir + m.files.length) % m.files.length;
    renderModal();
  }
  function closeModal() {
    const m = S.modal;
    S.modal = null;
    renderModal();
    if (m?.type === "confirm") m.resolve(false); // Esc, Cancel, the ✕ or a click on the faded background
  }

  /**
   * Ask before doing something that can't be undone with a click. Resolves true when confirmed,
   * false when dismissed. Any open modal is replaced (and a pending confirm answered false).
   *   if (await confirmDialog({ title: "Drop 3 tickets?", body: "…", ok: "Drop", danger: true })) …
   */
  function confirmDialog({ title, body = "", ok = "Confirm", cancel = "Cancel", danger = false }) {
    if (S.modal?.type === "confirm") S.modal.resolve(false);
    return new Promise((resolve) => {
      S.modal = { type: "confirm", title, body, ok, cancel, danger, resolve };
      renderModal();
    });
  }
  function confirmOk() {
    const m = S.modal;
    if (m?.type !== "confirm") return;
    S.modal = null;
    renderModal();
    m.resolve(true);
  }
  function openCmd(mode, ctx) {
    S.modal = { type: "cmd", q: "", sel: 0, mode: mode ?? null, ctx: ctx ?? contextTicket()?.id ?? null };
    renderModal();
  }

  async function runCmd(i) {
    const m = S.modal;
    const c = m.items?.[i];
    if (!c || c.off) return;
    const r = await c.run();
    if (r?.mode) {
      S.modal = { ...m, mode: r.mode, q: "", sel: 0 };
      renderModal();
    } else if (r?.modal) {
      S.modal = r.modal;
      renderModal();
    } else closeModal();
  }

  async function submitTyped() {
    const m = S.modal;
    const v = m.q.trim();
    if (!v) return;
    if (m.mode === "position") {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) return toast("Type a position, like 3", { error: true });
      await post(`tickets/${m.ctx}/move`, { position: n });
    } else if (await post(`tickets/${m.ctx}/note`, { text: v })) toast("Note added");
    closeModal();
  }

  async function createTicket() {
    const m = S.modal;
    if (!m.title.trim()) return toast("Give the ticket a title", { error: true });
    const csv = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);
    const r = await post("tickets", { title: m.title, notes: m.notes, acceptance: m.acceptance.filter((a) => a.trim()), priority: m.priority, kind: m.kind, area: csv(m.area), atlas: csv(m.atlas) });
    if (!r) return;
    closeModal();
    let sent = 0;
    for (const im of m.images) if (await post(`tickets/${r.id}/images`, { name: im.name, data: im.data })) sent++;
    if (sent < m.images.length) toast(`${m.images.length - sent} image${m.images.length - sent === 1 ? "" : "s"} could not be attached`, { error: true });
    // a follow-up opens straight away, so images of the problem can be dropped on it
    if (m.followUp) return go(link(r.id));
    toast(r.status === "triage" ? "Added to triage for the foreman" : "Added to the backlog", { action: { label: "Open", run: () => go(link(r.id)) } });
  }

  // ------------------------------------------------------------------ actions

  /** Drop every ticket in a status (or just `ids` among them), after asking. */
  async function dropAll(status, ids) {
    const n = ids?.length ?? withStatus(status).length;
    const label = STATUS[status][0].toLowerCase();
    const ok = await confirmDialog({
      title: `Drop ${n} ${label} ticket${n === 1 ? "" : "s"}?`,
      body: `${ids ? "The selected tickets" : `Every ${label} ticket`} will be dropped and nothing more will be done on ${n === 1 ? "it" : "them"}. You can reopen a dropped ticket one at a time, but this can't be undone in one go.`,
      ok: `Drop ${n}`,
      danger: true,
    });
    if (!ok) return;
    for (const id of ids ?? []) delete S.ui.picked[id];
    const r = await post("tickets/drop-all", { status, ids });
    if (r) toast(`Dropped ${r.dropped} ${STATUS[status][0].toLowerCase()} ticket${r.dropped === 1 ? "" : "s"}`);
    render();
  }

  async function dropTicket(id) {
    const title = titleOf(id) ?? id;
    if (await post(`tickets/${id}/drop`)) toast(`Dropped “${short(title, 40)}”`, { action: { label: "Undo", run: () => post(`tickets/${id}/retry`) } });
  }
  async function importNext() {
    const r = await post("roadmap/import", { next: 1 });
    if (r) toast(r.added.length ? `Imported “${short(r.added[0].title, 50)}”` : "Nothing left to import");
  }

  const ACTIONS = {
    cmd: () => openCmd(),
    "search-open": (el) => (clearSearch(), go(link(el.dataset.id))),
    "search-graph": (el) => (clearSearch(), go(graphLink(el.dataset.id))),
    "search-note": (el) => (clearSearch(), openCmd("note", el.dataset.id)),
    "search-prio": (el) => (clearSearch(), openCmd("priority", el.dataset.id)),
    "search-top": (el) => (clearSearch(), post(`tickets/${el.dataset.id}/move`, {})),
    new: () => {
      S.modal = newTicketModal();
      renderModal();
    },
    close: closeModal,
    shots: () => {
      const files = S.detail?.shots ?? [];
      if (!files.length) return;
      S.modal = { type: "shots", id: S.detail.ticket.id, files, i: 0 };
      renderModal();
    },
    images: (el) => {
      const imgs = S.detail?.images ?? [];
      if (!imgs.length) return;
      S.modal = { type: "shots", base: "images", id: S.detail.ticket.id, files: imgs.map((i) => i.file), names: imgs.map((i) => i.name), i: Number(el.dataset.v) || 0 };
      renderModal();
    },
    attach: () => document.getElementById("attach-input")?.click(),
    "nt-attach": () => document.getElementById("nt-attach-input")?.click(),
    "nt-unimage": (el) => {
      S.modal?.images?.splice(Number(el.dataset.v), 1);
      paintNewImages();
    },
    "nt-unacc": (el) => {
      const m = S.modal;
      if (m?.type !== "new") return;
      const i = Number(el.dataset.v);
      m.acceptance.splice(i, 1);
      if (!m.acceptance.length || m.acceptance[m.acceptance.length - 1].trim()) m.acceptance.push("");
      renderModal();
      // land on the line that took the removed one's place, not back on the title
      $modal.querySelector(`[data-nt="acc"][data-i="${Math.min(i, m.acceptance.length - 1)}"]`)?.focus();
    },
    followup: (el) => {
      const t = byId(el.dataset.id);
      if (!t) return;
      S.modal = followUpModal(S.detail?.ticket?.id === t.id ? { ...t, ...S.detail.ticket } : t);
      renderModal();
    },
    "unlink-image": async (el) => {
      if (await post(`tickets/${el.dataset.id}/unlink-image`, { file: el.dataset.v })) toast("Image unlinked");
    },
    "shot-prev": () => shotStep(-1),
    "shot-next": () => shotStep(1),
    "shot-go": (el) => {
      if (S.modal?.type !== "shots") return;
      S.modal.i = Number(el.dataset.v) || 0;
      renderModal();
    },
    "close-scrim": (el, e) => e.target === el && closeModal(),
    "confirm-ok": confirmOk,
    cmdrun: (el) => runCmd(Number(el.dataset.v)),
    create: createTicket,
    setreset: async (el) => (await saveSettings({ [el.dataset.v]: { reset: true } })) && toast("Back to the default"),
    setdiscard: () => {
      for (const k of Object.keys(S.drafts)) if (k.startsWith("set:")) delete S.drafts[k];
      render();
    },
    setflip: (el) => {
      const f = S.state.settings.fields.find((x) => x.key === el.dataset.v);
      if (!f) return;
      const next = !settingState(f).value;
      if (next === f.value) delete S.drafts[setKey(f)];
      else S.drafts[setKey(f)] = next;
      render();
    },
    setpick: (el) => {
      const f = S.state.settings.fields.find((x) => x.key === el.dataset.v);
      if (!f) return;
      if (el.dataset.o === f.value) delete S.drafts[setKey(f)];
      else S.drafts[setKey(f)] = el.dataset.o;
      render();
    },
    setlistadd: (el) => addListEntry(el.dataset.v),
    setharnessadd: addHarness,
    setlistdel: async (el) => {
      const f = S.state.settings.fields.find((x) => x.key === el.dataset.v);
      if (!f) return;
      const removed = f.value[Number(el.dataset.i)];
      const next = f.value.filter((_, i) => i !== Number(el.dataset.i));
      if (await saveSettings({ [f.key]: next })) toast(`Removed ${removed}`);
    },
    impdismiss: async (el) => {
      const ids = el.dataset.id ? [el.dataset.id] : newImprovements().map((i) => i.id);
      if (ids.length && (await post("improvements/dismiss", { ids }))) toast(ids.length === 1 ? "Dismissed" : `Dismissed ${ids.length} suggestions`);
    },
    imprestore: async (el) => (await post("improvements/dismiss", { ids: [el.dataset.id], restore: true })) && toast("Restored"),
    impopen: (el, e) => {
      if (e.target.closest("a, button")) return; // the title link and the buttons handle themselves
      go(impLink(el.dataset.v));
    },
    usageby: (el) => ((S.ui.usageBy = el.dataset.v), render()),
    usagetable: () => ((S.ui.usageTable = !S.ui.usageTable), render()),
    impshow: () => ((S.ui.impDismissed = !S.ui.impDismissed), render()),
    setjump: (el) => document.getElementById(el.dataset.v)?.scrollIntoView({ behavior: "smooth", block: "start" }),
    pause: () => post("loop/pause"),
    resume: () => post("loop/resume"),
    stop: () => post("loop/stop"),
    cycle: async () => (await post("loop/cycle")) && toast("Running one cycle: sensing, triage, then tickets"),
    monitor: async () => (await post("loop/monitor")) && toast("Monitor run requested: it reviews the report and updates worker context"),
    "discover-open": () => openStart("discover"),
    livetab: (el) => ((S.ui.liveTab = el.dataset.v), render()),
    "chat-suggest": (el) => {
      S.drafts["ask:new"] = el.dataset.v;
      return askScribe(el.dataset.v);
    },
    "chat-delete": async (el) => {
      const id = el.dataset.id;
      if (!(await confirmDialog({ title: "Delete this chat?", body: "The conversation goes; what the scribe wrote to the atlas and FAQ stays.", ok: "Delete", danger: true }))) return;
      if (!(await post("scribe/delete", { chat: id }))) return;
      if (S.route.id === id) go("#/scribe");
    },
    backlogtab: (el) => ((S.ui.backlogTab = el.dataset.v), render()),
    dropall: (el) => dropAll(el.dataset.v),
    // on Review/Failed/Blocked: the ticked rows, or the whole section when none are ticked
    dropbulk: (el) => {
      const ts = withStatus(el.dataset.v);
      const picked = ts.filter((t) => S.ui.picked[t.id]).map((t) => t.id);
      return dropAll(el.dataset.v, picked.length ? picked : undefined);
    },
    boardmore: (el) => ((S.ui.boardMore[el.dataset.v] = !S.ui.boardMore[el.dataset.v]), render()),
    roadmapall: () => ((S.ui.roadmapAll = !S.ui.roadmapAll), render()),
    startmode: (el) => ((S.ui.startMode = el.dataset.v), render(), document.getElementById("start-prompt")?.focus()),
    notes: () => ((S.ui.notesOpen = !S.ui.notesOpen), render()),
    file: (el) => {
      const first = S.detail?.diff?.files[0]?.path;
      S.ui.files[el.dataset.v] = !(S.ui.files[el.dataset.v] ?? el.dataset.v === first);
      render();
    },
    top: (el) => post(`tickets/${el.dataset.id}/move`, {}),
    drop: (el) => dropTicket(el.dataset.id),
    retry: async (el) => (await post(`tickets/${el.dataset.id}/retry`)) && toast("Sent back to the queue"),
    gzoom: (el) => {
      if (el.dataset.v === "fit") return graphFit();
      const w = document.getElementById("gwrap");
      if (w) graphZoom(el.dataset.v === "in" ? 1.25 : 0.8, w.clientWidth / 2, w.clientHeight / 2);
    },
    checkout: async (el) => {
      const r = await post(`tickets/${el.dataset.id}/checkout`, { back: el.dataset.v === "back" });
      if (r) toast(`Checked out ${r.branch}`);
    },
    accept: async (el) => {
      const id = el.dataset.id;
      if (!(await post(`tickets/${id}/accept`))) return;
      toast("Merging: rebase, gate, then fast-forward. This takes a minute.");
      if (S.route.page !== "ticket" || S.route.id !== id) return;
      // remember what follows it on the Review tab (wrapping round), to open once the merge is through
      const list = withStatus("review").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((t) => t.id);
      const i = list.indexOf(id);
      S.ui.afterAccept[id] = [...list.slice(i + 1), ...list.slice(0, Math.max(0, i))];
    },
    import: importNext,
    pick: (el) => {
      if (el.checked) S.ui.picked[el.dataset.id] = true;
      else delete S.ui.picked[el.dataset.id];
      render();
    },
    pickall: (el) => {
      for (const t of withStatus(el.dataset.v)) {
        if (el.checked) S.ui.picked[t.id] = true;
        else delete S.ui.picked[t.id];
      }
      render();
    },
    bulk: (el) => {
      const status = el.dataset.v;
      const ts = bulkTargets(status);
      const unpick = () => ts.forEach((t) => delete S.ui.picked[t.id]);
      if (status !== "review")
        return (async () => {
          unpick();
          let n = 0;
          for (const t of ts) if (await post(`tickets/${t.id}/retry`)) n++;
          if (n) toast(`Sent ${n} ticket${n === 1 ? "" : "s"} back to the queue`);
        })();
      // merging is not undone with a click: ask first
      return (async () => {
        const todo = ts.filter((t) => S.state.ops[`accept:${t.id}`]?.state !== "running");
        const k = todo.length;
        const sure = await confirmDialog({
          title: `Merge ${k} branch${k === 1 ? "" : "es"} into ${S.state.cfg.mainBranch}?`,
          body: "Each one is rebased, gated, then fast-forwarded, one at a time. A merge can't be undone from here.",
          ok: `Merge ${k}`,
        });
        if (!sure) return;
        unpick();
        let n = 0;
        for (const t of todo) if (S.state.ops[`accept:${t.id}`]?.state !== "running" && (await post(`tickets/${t.id}/accept`))) n++;
        if (n) toast(`Merging ${n} branch${n === 1 ? "" : "es"}, one at a time: rebase, gate, then fast-forward`);
      })();
    },
    note: (el) => {
      S.hover = el.dataset.id;
      openCmd("note");
    },
    "focus-reject": () => document.getElementById("reject-reason")?.focus(),
  };

  // review rows: right-click for the actions that fit the ticket's status, without opening it
  let $menu = null;
  function closeMenu() {
    $menu?.remove();
    $menu = null;
  }
  /** Open a menu of `html` at the pointer, kept on screen. */
  function openMenu(e, label, html, cls = "") {
    $menu = document.createElement("div");
    $menu.className = `ctxmenu${cls ? ` ${cls}` : ""}`;
    $menu.setAttribute("role", "menu");
    $menu.setAttribute("aria-label", label);
    $menu.innerHTML = html;
    document.body.append($menu);
    $menu.style.left = `${Math.max(4, Math.min(e.clientX, innerWidth - $menu.offsetWidth - 4))}px`;
    $menu.style.top = `${Math.max(4, Math.min(e.clientY, innerHeight - $menu.offsetHeight - 4))}px`;
  }
  // the loop bar's "Needs you": right-click to type a new hold limit (queue.maxInterjections) in place
  const HOLD_KEY = "queue.maxInterjections";
  function holdMenu(e) {
    const f = S.state.settings?.fields.find((x) => x.key === HOLD_KEY);
    if (!f) return false;
    e.preventDefault();
    const range = rangeText(f);
    openMenu(
      e,
      f.label,
      `<form class="ctxform" data-submit="holdmax" novalidate>
        <label for="hold-max">${esc(f.label)}</label>
        <div class="row"><input type="text" id="hold-max" class="setin num" inputmode="numeric" value="${esc(shown(f.value))}" autocomplete="off" spellcheck="false">
          <button type="submit" class="btn primary sm">Set</button></div>
        <p class="hint">${range ? `${esc(range)} · ` : ""}0 never holds · ${S.state.hold.n} need you now</p></form>`,
      "wide",
    );
    const input = $menu.querySelector("input");
    input.focus();
    input.select();
    return true;
  }
  async function saveHoldMax() {
    const input = document.getElementById("hold-max");
    const f = S.state.settings.fields.find((x) => x.key === HOLD_KEY);
    if (!input || !f) return;
    const s = input.value.trim();
    const n = Number(s);
    const bad = !s || !Number.isInteger(n) || (f.min != null && n < f.min) || (f.max != null && n > f.max);
    if (bad) {
      input.classList.add("err");
      $menu.querySelector(".hint").textContent = `Must be a whole number${rangeText(f) ? `, ${rangeText(f)}` : ""}`;
      $menu.querySelector(".hint").classList.add("bad");
      return input.focus();
    }
    closeMenu();
    if (n === f.value) return;
    if (await saveSettings({ [HOLD_KEY]: n })) toast(n ? `Holding new work at ${n} waiting on you` : "Never holding new work");
  }

  document.addEventListener("contextmenu", (e) => {
    const row = e.target.closest?.("[data-ctx]");
    closeMenu();
    if (e.target.closest?.("[data-holdctx]") && holdMenu(e)) return;
    const t = row && byId(row.dataset.ctx);
    if (!t) return;
    e.preventDefault();
    const item = (act, icon, label) => `<button type="button" class="cmd" role="menuitem" data-act="${act}" data-id="${t.id}"><span class="ic">${icon}</span><span class="ell">${label}</span></button>`;
    const items = [];
    if (["blocked", "failed"].includes(t.status)) items.push(item("retry", "↻", "Retry"));
    if (t.status === "review" && S.state.ops[`accept:${t.id}`]?.state !== "running") items.push(item("accept", "✓", "Accept and merge"));
    items.push(item("note", "✎", "Add note"));
    items.push(`<a class="cmd" role="menuitem" href="${link(t.id)}"><span class="ic">→</span><span class="ell">Open ticket</span></a>`);
    items.push(`<a class="cmd" role="menuitem" href="${graphLink(t.id)}"><span class="ic">◇</span><span class="ell">Open in graph</span></a>`);
    if (["open", "triage", "blocked", "failed", "review"].includes(t.status)) items.push(item("drop", "×", "Drop ticket"));
    openMenu(e, t.title, items.join(""));
    $menu.querySelector(".cmd").focus();
  });
  for (const ev of ["scroll", "resize", "hashchange"]) window.addEventListener(ev, closeMenu, true);
  window.addEventListener("blur", closeMenu); // the window itself: focus moving between items doesn't reach here
  document.addEventListener("keydown", (e) => {
    if (!$menu) return;
    if (e.key === "Escape") closeMenu();
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && $menu.querySelector(".cmd")) {
      e.preventDefault();
      const all = [...$menu.querySelectorAll(".cmd")];
      const i = all.indexOf(document.activeElement) + (e.key === "ArrowDown" ? 1 : -1);
      all[(i + all.length) % all.length].focus();
    }
  });

  document.addEventListener("click", (e) => {
    if (S.ui.search.q && !e.target.closest?.(".side-search")) clearSearch();
    const inMenu = $menu?.contains(e.target);
    if (inMenu && e.target.closest(".ctxform")) return; // typing in a menu's field: its form handles itself
    closeMenu(); // any click closes it; one on an item still runs below
    if (inMenu && !e.target.closest("[data-act]")) return;
    const el = e.target.closest("[data-act]");
    if (!el || el.disabled) return;
    if (el.tagName === "A") e.preventDefault();
    const key = busyKey(el);
    if (S.busy.has(key)) return;
    track(key, ACTIONS[el.dataset.act]?.(el, e));
  });

  // graph: drag anywhere to pan (a drag that starts on a ticket doesn't open it), wheel to zoom at the pointer
  document.addEventListener("pointerdown", (e) => {
    const wrap = e.target.closest?.("#gwrap");
    if (!wrap || e.button !== 0) return;
    S.pan = { sx: e.clientX, sy: e.clientY, x: S.ui.graph.x, y: S.ui.graph.y, moved: false };
  });
  document.addEventListener("pointermove", (e) => {
    const p = S.pan;
    if (!p) return;
    const dx = e.clientX - p.sx;
    const dy = e.clientY - p.sy;
    if (!p.moved && Math.hypot(dx, dy) < 4) return;
    if (!p.moved) document.getElementById("gwrap")?.classList.add("panning");
    p.moved = true;
    S.ui.graph.x = p.x + dx;
    S.ui.graph.y = p.y + dy;
    graphApply();
  });
  const endPan = () => {
    if (!S.pan) return;
    const moved = S.pan.moved;
    S.pan = null;
    document.getElementById("gwrap")?.classList.remove("panning");
    if (moved) {
      // swallow the click that ends the drag, so letting go over a ticket doesn't open it
      const eat = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      };
      document.addEventListener("click", eat, { capture: true, once: true });
      setTimeout(() => document.removeEventListener("click", eat, { capture: true }), 0);
    }
    if (S.renderQueued) {
      S.renderQueued = false;
      render();
    }
  };
  document.addEventListener("pointerup", endPan);
  document.addEventListener("pointercancel", endPan);
  document.addEventListener(
    "wheel",
    (e) => {
      const wrap = e.target.closest?.("#gwrap");
      if (!wrap) return;
      e.preventDefault();
      const r = wrap.getBoundingClientRect();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      graphZoom(Math.exp(-dy * 0.0015), e.clientX - r.left, e.clientY - r.top);
    },
    { passive: false },
  );
  /** Light up one ticket and its links and fade the rest (null clears it). */
  function graphHighlight(id) {
    const svgEl = document.getElementById("gsvg");
    if (!svgEl) return;
    const n = id ? svgEl.querySelector(`.gn[data-id="${id}"]`) : null;
    if (!n) id = null;
    if (svgEl.dataset.hl === (id ?? "")) return;
    svgEl.dataset.hl = id ?? "";
    svgEl.classList.toggle("hl", !!id);
    for (const p of svgEl.querySelectorAll(".ge.on, .gn.on")) p.classList.remove("on");
    if (!id) return;
    n.classList.add("on");
    for (const p of svgEl.querySelectorAll(`.ge[data-a="${id}"], .ge[data-b="${id}"]`)) {
      p.classList.add("on");
      svgEl.querySelector(`.gn[data-id="${p.dataset.a === id ? p.dataset.b : p.dataset.a}"]`)?.classList.add("on");
    }
  }
  // hovering a ticket lights up its links and fades the rest
  document.addEventListener("mouseover", (e) => {
    if (S.pan?.moved || S.ui.graphPin) return;
    graphHighlight(e.target.closest?.(".gn")?.dataset.id ?? null);
  });
  // opened from a ticket: its highlight stays until the mouse really moves, then hover takes over
  document.addEventListener("mousemove", (e) => {
    const pin = S.ui.graphPin;
    if (!pin) return;
    if (!pin.from) return void (pin.from = [e.clientX, e.clientY]);
    if (Math.hypot(e.clientX - pin.from[0], e.clientY - pin.from[1]) < 6) return;
    S.ui.graphPin = null;
    graphHighlight(e.target.closest?.(".gn")?.dataset.id ?? null);
  });

  /** Upload image files and link them to the ticket, one request each. */
  async function attachFiles(id, files) {
    const imgs = [...files].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (!imgs.length) return toast("Only PNG, JPEG, GIF and WebP images can be attached", { error: true });
    let ok = 0;
    for (const f of imgs) {
      const data = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(r.result);
        r.onerror = () => rej(r.error);
        r.readAsDataURL(f);
      }).catch(() => null);
      if (data && (await post(`tickets/${id}/images`, { name: f.name || "pasted image", data }))) ok++;
    }
    if (ok) toast(`${ok} image${ok === 1 ? "" : "s"} attached`);
  }
  const ticketForImages = () => (S.route.page === "ticket" && S.detail?.ticket ? S.detail.ticket.id : null);
  // paste an image anywhere on a ticket page (a note box included) to attach it,
  // or into the open new-ticket modal to hold it until the ticket is created
  document.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (S.modal?.type === "new") {
      if (!files.length) return;
      e.preventDefault();
      return void addNewImages(files);
    }
    const id = ticketForImages();
    if (!id || !files.length) return;
    e.preventDefault();
    attachFiles(id, files);
  });
  document.addEventListener("dragover", (e) => {
    if (S.modal?.type === "new" && e.dataTransfer?.types?.includes("Files")) {
      e.preventDefault();
      document.getElementById("nt-imgs")?.classList.add("over");
      return;
    }
    const zone = ticketForImages() && e.dataTransfer?.types?.includes("Files") ? document.querySelector(".images[data-drop]") : null;
    if (!zone) return;
    e.preventDefault();
    zone.classList.add("over");
  });
  document.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget || !document.documentElement.contains(e.relatedTarget)) document.querySelector(".images.over")?.classList.remove("over");
  });
  document.addEventListener("drop", (e) => {
    if (S.modal?.type === "new") {
      document.getElementById("nt-imgs")?.classList.remove("over");
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      return void addNewImages(e.dataTransfer.files);
    }
    const id = ticketForImages();
    if (!id || !e.dataTransfer?.files?.length) return;
    e.preventDefault();
    document.querySelector(".images.over")?.classList.remove("over");
    attachFiles(id, e.dataTransfer.files);
  });

  document.addEventListener("change", (e) => {
    const el = e.target;
    if (el.id === "nt-attach-input") {
      if (el.files?.length) addNewImages(el.files);
      el.value = "";
      return;
    }
    if (el.id === "attach-input") {
      if (el.files?.length) attachFiles(el.dataset.id, el.files);
      el.value = "";
      return;
    }
    if (el.dataset.gopt) {
      S.ui.graphOpt[el.dataset.gopt] = el.checked;
      S.ui.graph.fitted = false; // a different set of tickets: frame it again
      render();
      return;
    }
    if (el.dataset.change === "prio") post(`tickets/${el.dataset.id}/priority`, { priority: Number(el.value) });
    if (el.dataset.draft && el.type === "checkbox") S.drafts[el.dataset.draft] = el.checked;
    if (el.dataset.nt && el.tagName === "SELECT") {
      S.modal[el.dataset.nt] = el.dataset.nt === "priority" ? Number(el.value) : el.value;
      renderModal();
    }
  });

  document.addEventListener("input", (e) => {
    const el = e.target;
    if (el.dataset.draft && el.type !== "checkbox") S.drafts[el.dataset.draft] = el.value;
    if (el.dataset.draft?.startsWith("set:")) render(); // range, error, dimming and the save bar follow what is typed
    if (el.id === "chat-q") growChatBox(el);
    if (el.id === "set-q") {
      S.ui.setq = el.value;
      render();
    }
    if (el.id === "side-q") {
      S.ui.search = { q: el.value, sel: 0 };
      refreshSearch();
    }
    if (el.id === "cmd-q") {
      S.modal.q = el.value;
      if (S.modal.mode !== "position" && S.modal.mode !== "note") {
        S.modal.sel = 0;
        renderModal();
      }
    }
    const m = S.modal;
    if (el.dataset.nt && m?.type === "new" && el.tagName !== "SELECT") {
      if (el.dataset.nt === "acc") {
        const i = Number(el.dataset.i);
        m.acceptance[i] = el.value;
        if (i === m.acceptance.length - 1 && el.value.trim()) {
          // keep one empty line at the end to type the next outcome into
          m.acceptance.push("");
          renderModal();
          const again = $modal.querySelector(`[data-nt="acc"][data-i="${i}"]`);
          again.focus();
          again.setSelectionRange(again.value.length, again.value.length);
          return;
        }
      } else m[el.dataset.nt] = el.value;
      // the status chip and the placement hint follow what is typed, without rebuilding the form
      const triage = m.kind === "feature" && !m.acceptance.some((a) => a.trim());
      document.getElementById("nt-status").innerHTML = `${mark(triage ? "triage" : "open", "#1C1C20", "sm")}${triage ? "Triage" : "Open"}`;
      document.getElementById("nt-hint").textContent = placeHint(m);
    }
  });

  document.addEventListener("submit", (e) => {
    e.preventDefault();
    const key = `submit:${e.target.dataset.submit}:${e.target.dataset.id ?? ""}`;
    if (!S.busy.has(key)) track(key, onSubmit(e));
  });
  async function onSubmit(e) {
    const f = e.target;
    const id = f.dataset.id;
    if (f.dataset.submit === "create") return createTicket();
    if (f.dataset.submit === "holdmax") return saveHoldMax();
    if (f.dataset.submit === "ask") {
      const text = (S.drafts[`ask:${S.route.id ?? "new"}`] ?? "").trim();
      if (!text) return;
      return askScribe(text);
    }
    if (f.dataset.submit === "settings") {
      // Enter in the search box jumps to the best match rather than saving the form
      if (document.activeElement?.id === "set-q") {
        document.querySelector(".settings .setrow .ctl :is(input, button):not(:disabled)")?.focus();
        return;
      }
      // Enter in a list's field adds the entry rather than saving the form
      const list = document.activeElement?.dataset?.list;
      if (list) return addListEntry(list);
      if (document.activeElement?.dataset?.harnessadd) return addHarness();
      const form = settingsForm();
      if (!form.changed.length) return;
      if (form.invalid) return toast("Fix the highlighted value first", { error: true });
      const values = Object.fromEntries(form.changed.map((r) => [r.f.key, r.value]));
      if (await saveSettings(values)) toast(`Saved to ${S.state.settings.file}`);
      return;
    }
    if (f.dataset.submit === "reject") {
      const reason = (S.drafts[`reject:${id}`] ?? "").trim();
      if (!reason) return toast("Say what is wrong: the worker reads it on its next attempt", { error: true });
      if (await post(`tickets/${id}/reject`, { reason, fresh: !!S.drafts[`fresh:${id}`] })) {
        delete S.drafts[`reject:${id}`];
        toast("Rejected and reopened");
      }
    } else if (f.dataset.submit === "note") {
      const text = (S.drafts[`note:${id}`] ?? "").trim();
      if (!text) return toast("The note is empty", { error: true });
      const retry = e.submitter?.dataset.v === "retry";
      if (await post(`tickets/${id}/note`, { text, retry })) {
        delete S.drafts[`note:${id}`];
        toast(retry ? "Note added and sent back to work" : "Note added");
        loadDetail(id);
      }
    } else if (f.dataset.submit === "discover") {
      if (!(await post("discover", { fresh: S.state.discovery.state === "done" }))) return;
      toast("Discover started: watch it here");
      S.ui.liveTab = "agents";
      go("#/live");
    } else if (f.dataset.submit === "start") {
      const mode = S.ui.startMode;
      const prompt = (S.drafts[`start:${mode}`] ?? "").trim();
      if (!prompt) return toast("Describe what you want first", { error: true });
      const r = await post("start", { mode, prompt });
      if (!r) return;
      delete S.drafts[`start:${mode}`];
      if (mode === "discovery") {
        toast("Added to triage: the foreman picks it up on the loop’s next cycle");
        go(link(r.id));
      } else {
        toast("Setup started: watch it on the Live page");
        go("#/live");
      }
    }
  }

  // backlog: drag a row onto another to place it before that one
  const rowOf = (e) => e.target.closest?.("#order > .row");
  const clearOver = () => document.querySelectorAll(".row.over").forEach((r) => r.classList.remove("over"));
  document.addEventListener("dragstart", (e) => {
    const row = rowOf(e);
    if (!row) return;
    S.drag = row.dataset.id;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", S.drag);
    row.classList.add("drag");
  });
  document.addEventListener("dragover", (e) => {
    const row = rowOf(e);
    if (!row || !S.drag) return;
    e.preventDefault();
    if (S.over === row.dataset.id) return;
    S.over = row.dataset.id;
    clearOver();
    row.classList.add("over");
  });
  document.addEventListener("drop", (e) => {
    const row = rowOf(e);
    if (!row || !S.drag) return;
    e.preventDefault();
    if (row.dataset.id !== S.drag) post(`tickets/${S.drag}/move`, { before: row.dataset.id });
  });
  document.addEventListener("dragend", () => {
    S.drag = S.over = null;
    clearOver();
    document.querySelectorAll(".row.drag").forEach((r) => r.classList.remove("drag"));
    if (S.renderQueued) {
      S.renderQueued = false;
      render();
    }
  });
  document.addEventListener("mouseover", (e) => {
    const row = e.target.closest?.(".row.open");
    if (row) S.hover = row.dataset.id;
  });

  document.addEventListener("keydown", (e) => {
    const m = S.modal;
    const cmdKey = e.metaKey || e.ctrlKey;
    if (cmdKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      return m?.type === "cmd" ? closeModal() : openCmd();
    }
    if (m) {
      if (e.key === "Escape") {
        e.preventDefault();
        if (m.type === "cmd" && m.mode) {
          S.modal = { ...m, mode: null, q: "", sel: 0 };
          return renderModal();
        }
        return closeModal();
      }
      if (m.type === "new" && cmdKey && e.key === "Enter") return createTicket();
      if (m.type === "confirm") {
        if (e.key === "Enter" && !e.target.closest?.("[data-act=close]")) {
          e.preventDefault();
          return confirmOk();
        }
        return;
      }
      if (m.type === "shots" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        return shotStep(e.key === "ArrowLeft" ? -1 : 1);
      }
      if (m.type !== "cmd") return;
      const typed = m.mode === "position" || m.mode === "note";
      if (e.key === "Enter") {
        e.preventDefault();
        return typed ? submitTyped() : runCmd(m.sel);
      }
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !typed) {
        e.preventDefault();
        const n = m.items.length;
        const step = e.key === "ArrowDown" ? 1 : -1;
        for (let i = 1; i <= n; i++) {
          const next = (m.sel + step * i + n * i) % n;
          if (!m.items[next].off) {
            m.sel = next;
            break;
          }
        }
        renderModal();
      }
      return;
    }
    const el = e.target;
    if (el.id === "side-q") {
      const hits = searchHits();
      const s = S.ui.search;
      if (e.key === "Escape") return (e.preventDefault(), clearSearch());
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && hits.length) {
        e.preventDefault();
        s.sel = (s.sel + (e.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length;
        return refreshSearch();
      }
      if (e.key === "Enter" && hits[s.sel]) {
        e.preventDefault();
        const id = hits[s.sel].id;
        clearSearch();
        return go(e.shiftKey ? graphLink(id) : link(id));
      }
      return;
    }
    const typing = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
    if (typing) {
      if (el.id === "chat-q" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        return el.form.requestSubmit();
      }
      if (cmdKey && e.key === "Enter" && el.form) el.form.requestSubmit();
      return;
    }
    if (cmdKey || e.altKey || !S.state || S.route.page === "start") return;
    if (e.key === "/") return (e.preventDefault(), document.getElementById("side-q")?.focus());
    const k = e.key.toLowerCase();
    if (k === "c") {
      e.preventDefault();
      return ACTIONS.new();
    }
    const t = contextTicket();
    if (!t) return;
    if (k === "p" && !e.shiftKey && ["open", "triage"].includes(t.status)) (e.preventDefault(), openCmd("priority"));
    else if (k === "n" && !e.shiftKey) (e.preventDefault(), openCmd("note"));
    else if (k === "t" && e.shiftKey && t.status === "open") post(`tickets/${t.id}/move`, {});
    else if (k === "m" && e.shiftKey && t.status === "open") (e.preventDefault(), openCmd("position"));
  });

  connect();
})();

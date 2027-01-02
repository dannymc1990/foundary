# Software factory

One queue, specialists who sense, generalists who build, a scribe who remembers, and a monitor
that makes the next ticket cheaper than the last. You stay in the loop for what humans are best
at: using the app, deciding what it should become, and accepting the work.

```
                you ──"add" features, accept/reject──┐
                                                     ▼
 snapshot ─▶ sensors (bugs · ux · health) ─▶ ONE QUEUE ◀── foreman splits features
    ▲            │ also verify merged work        │
    │            ▼                                ▼  dispatcher (plain code: priority, area locks)
    │       verify: survived? ──no──▶ reopen   general workers ── ask ──▶ cache ─miss─▶ scribe
    │                                          (own worktree)                         (atlas)
    │                                             ▼
    └──────────── merge ◀── gate (lint · types · affected tests · test budget · scope · protected)
                                                  │
                          events.jsonl ─▶ monitor ─▶ .agents/context/*.md (travels with every ticket)
```

**Plain code**: the queue, dispatch, area locks, deduplication, flood caps, the gate, test impact,
the scribe cache, merging, metrics. **Models** only for judgement: sensing, splitting features,
building, answering questions, reflecting on the numbers.

---

## What's in the kit

```
AGENTS.md            universal project instructions (CLAUDE.md imports it via @AGENTS.md)
.agents/
  agents/            canonical harness-agnostic agent definitions:
    worker.md        general worker — one ticket, own worktree, [spec] tests first, gate
    gardener.md      prunes brittle/duplicate/slow tests (garden tickets)
    sensor-bugs.md   snapshot → defect tickets; verifies bug fixes
    sensor-ux.md     screenshots → UX tickets; verifies ux/feature tickets
    sensor-health.md trends across snapshots → health/garden tickets; verifies those
    foreman.md       splits your features into small parallel tickets carrying context
    monitor.md       reads the report, promotes repeated answers into shared context
    discover.md      ONE-OFF for an existing repo: map it, brief scribes, fill the atlas
    setup.md         ONE-OFF for a new repo: skeleton, standards, scribe adapted, first tickets
    scribe.md        prose owner & resident codebase expert
  context/           short facts sent with every ticket (common.md, worker.md, <kind>.md, <sensor>.md)
  atlas/             self-verifying subsystem cache kept by the scribe
  skills/            interactive skills (e.g. foundary/: SKILL.md, and FOUNDRY.md, this guide)
  hooks.json         Antigravity lifecycle hooks → node_modules/foundary/hooks/
.claude/
  settings.json      Claude Code permissions and hooks → node_modules/foundary/hooks/
  agents/            thin Claude Code adapters (native tools/models → .agents/agents/)
  skills/            thin Claude Code skill shims (→ .agents/skills/)
node_modules/foundary/
  package.json       the installed package (`foundary`)
  cli.js             `bun foundary <command>`
  atlas.js           `bun run atlas stamp|check|index|list` (the scribe's atlas tool)
  hooks/             dual-protocol hooks (Claude Code & Antigravity): block protected edits/suppressions, lint every edit
  lib/               queue, loop, gate, test impact, scribe cache, snapshot, report, git, harness runner
  templates/         biome.template.json, CODE_STANDARDS.md, context, CI
```

Runtime state lives in `.foundary/` at the root of the repository the factory is set up in (git-ignored):
tickets, events, snapshots, reports, answer cache, locks. The factory's code stays in `node_modules/foundary/`.
Set `FACTORY_STATE` to an absolute path to keep the state somewhere else. Before it was called `.foundary/`
it was `.factory/`; an old folder is moved by the first command run while no loop or dashboard uses it.

---

## Prerequisites

- **Bun** ≥ 1.1 and **git**.
- **An agent CLI** on `PATH` and logged in — either:
  - **Claude Code CLI** (`claude`, default `harness.provider: "claude"`): runs headlessly with
    `claude -p --output-format stream-json`. Check that `echo hi | claude -p --output-format json` prints
    JSON with `total_cost_usd`.
  - **Antigravity CLI** (`agy`, `harness.provider: "agy"` or `FACTORY_HARNESS=agy`): runs headlessly with
    `agy -p --output-format stream-json --agent <name>`.
  - **Custom CLI**: any other exe listed under Settings → Harnesses; its assignment's args take `{agent}`,
    `{agentFile}`, `{model}`, `{cwd}` and `{resume}`.
- **A linter** (optional): `init` sets up Biome, ESLint, Oxlint or none, and installs it. Any other: set `gate.lint`
  and `standards.fileCheck` in `foundary.config.js`.
- Optional: **Playwright** for screenshots (`bun add -d playwright && bunx playwright install chromium`).

---

## Install: existing repo (use **discover**)

1. **Install the package** in the repo root: `bun add --trust github:dannymc1990/foundary`.
   It adds the agents and skills to `.agents/` and `.claude/`, and keeps any you already have.
   Without `--trust` Bun blocks the install script and the next step adds them.
2. **Wire it:** `bun foundary init --lite` asks the app name and main branch and uses the defaults for the rest.
   Without `--lite` it goes through every option, starting on its default. Both write `foundary.config.js` with
   every option in it. `bun foundary init --linter` changes the linter later.
   This adds the `atlas` and `gate` scripts (`bun foundary` is the package's bin), `foundary.config.js`, the hooks in
   `.agents/hooks.json` and `.claude/settings.json`, the git pre-commit gate, `.agents/context/common.md`, the atlas
   folders and the FAQ index. It also adds a config for the linter and a standards doc, but only if you
   don't have them.
3. **Point the config at your repo** (`foundary.config.js`): `mainBranch`, `atlas.tiers` (must
   match your scribe's tier folders), and `standards.doc` (default `docs/CODE_STANDARDS.md`).
   Discover tunes the rest.
4. **Fit your scribe** (see *Your scribe* below).
5. **Commit**, then run discovery. Either:
   - interactively (recommended the first time, so you can watch): open your coding agent (`claude` or `agy`) in the repo and
     say *"use the discover agent"*, or
   - headless: `bun foundary discover`, or **Discover…** on the dashboard (stop the loop first).

   Discover ticks off its steps in `.agents/discovery-checklist.md`. If it is interrupted, run it again and it
   continues from the first open step; `--fresh` starts over and `--status` says how far it got. Without
   that file discover counts as not done, so commit it with the rest.

   Discover maps subsystems by churn, briefs one scribe per tier in parallel to write and stamp
   atlas pages, seeds `.agents/context/common.md`, aligns the standards with what the code
   actually does, sets real snapshot/gate/test commands, and reports baseline lint/type counts.
   It does **not** mass-fix the repo. The gate only checks changed files, so standards ratchet
   in as code gets touched.
6. **Review and commit** what discover produced. `bun run atlas check` should say all fresh.
7. **First cycle:** `bun foundary run --once`, then `bun foundary status`.

## Install: new repo (use **setup**)

1. `git init`, `bun init -y`, `bun add --trust github:dannymc1990/foundary`.
2. Open your coding agent (`claude` or `agy`) in the repo and say *"use the setup agent"*. It asks five questions (what the
   app is, stack, monorepo or not, linter, your name), then builds the skeleton with one proven slice
   per tier, runs `init`, writes standards and the docs map, **adapts the scribe** to this
   project, verifies gate/tests/snapshot, briefs the scribe on the slice, and adds your first
   feature tickets.
3. Review, commit, `bun foundary run --once`.

---

## Your scribe

Your scribe works with the factory as-is. Questions arrive as `Human question: …` (from
`bun foundary ask --human`) or `Agent question (from worker): …`, which matches its "knowing who
is asking" rule. The factory appends two lines it parses (`ATLAS:` and `CONFIDENCE:`), so the
scribe file doesn't need to know about the cache.

It is generic. Worth adapting to your project (or let the setup agent do it): your name in its
reporting line, the example tiers (yours are `atlas.tiers`), and the path of your standards doc if it
is not `docs/CODE_STANDARDS.md`. If you have your own atlas tool, point the `atlas` script at it: the
cache's freshness check goes through `bun run atlas check` and reads lines starting with `fresh`/`stale`.

The scribe runs in its own worktree (`<repo>.worktrees/_scribe`, branch `factory/scribe`), one
at a time behind a lock, so atlas pages and `stamps.json` never conflict between parallel
workers. Its commits merge into main automatically in auto mode. In review mode,
`bun foundary merge-scribe` merges them, and `status` tells you when there's something waiting.

---

## Enforcing code standards

Standards are enforced in layers. Each layer catches problems earlier and more cheaply than the
next, and the same rules apply to you and to the agents.

| Layer | When | What it enforces | Who can bypass |
|---|---|---|---|
| **1. Context** | before writing | `standards.doc` named in every ticket; `.agents/context/*.md` facts | — (advice only) |
| **2. PreToolUse hook** | before each edit | read-only roles can't edit; workers can't edit protected paths (lint/test config, `docs/`, `.agents/`, `.claude/`, `AGENTS.md`, `CLAUDE.md`, `node_modules/foundary/`); no factory agent can add `biome-ignore`, `eslint-disable`, `@ts-ignore`, `.only`, `.skip` | interactive sessions you drive |
| **3. PostToolUse hook** | after each edit | auto-format + safe fixes on the file, then lint. Remaining errors go straight back to the agent, so it fixes them now rather than twenty edits later | nobody (also runs for you) |
| **4. Gate** | before merge | lint + typecheck on changed files, **affected** tests only (chunked to cap memory), test budget, scope vs ticket area, suppressions in the diff, protected paths | nobody: the orchestrator re-runs it itself |
| **5. pre-commit + CI** | agent commits / PRs | the same gate on staged files (`gate --staged`), only for commits made by factory agents (`FACTORY_ROLE` set): your own commits skip it. Plus `node_modules/foundary/templates/github-gate.yml` for PRs | `--no-verify` |
| **6. Verification** | after merge | sensors confirm the change held up at the next snapshot; regressions reopen with notes | — |

Three rules keep this honest:

- **Mechanical beats prose.** If a rule can be checked, put it in the linter's config or the gate and
  delete it from the standards doc. Prose standards are for judgement only. When the monitor
  sees the same gate failure repeatedly, it proposes turning it into a rule.
- **Agents can't weaken their own rules.** Lint config, test config, docs and the factory are
  protected. Workers can only *propose* rule changes in their summary.
- **Ratchet, don't big-bang.** The gate checks changed files only. Old code meets the standard
  when someone touches it, so adopting the factory never starts with a 5,000-error PR.

### Tests specifically

- Every acceptance criterion becomes **one `[spec]` test** (the name contains `[spec]`). These are
  the contract. The gardener never deletes them unless the behaviour is gone.
- **Test budget** per ticket (default: max(5, acceptance criteria + 2)) is enforced by the gate.
- The gate **warns** when a change adds snapshot assertions, edits existing tests, or touches
  code no test reaches. The report counts tickets that edit existing tests (your brittleness
  signal).
- **Affected tests only**: an import graph finds the tests that transitively import changed
  files, runs them in chunks of `tests.chunkSize` files per process, and runs the full suite when
  root config (`package.json`, lockfile, `tsconfig.json`, `bunfig.toml`) changes. Run the full
  suite in CI or nightly anyway; the import graph can't see dynamic imports or runtime-only
  dependencies.
- The **health sensor** files `garden` tickets from `bun foundary tests report` (churn ×
  exact-value asserts). The **gardener** prunes, using a "break it and see if anything else
  catches it" check before deleting.
- The **snapshot sensors are your end-to-end layer**, so the unit suite can stay small.

---

## Keeping the loop running

### Merge modes

- **review** (default): finished work waits on `factory/<id>` branches. You run
  `bun foundary review`, look at the diff, then `accept <id>` (rebase → gate → merge) or
  `reject <id> "reason"` (reopened with your reason; counts against its source). A rejected branch
  is kept and the next attempt starts from it, so the worker fixes what you named instead of
  rebuilding the ticket; `reject --fresh` throws it away and redoes it from main, and
  `retry <id> --from <branch|commit>` restarts from any earlier attempt, and merges it as it is if
  the worker finds nothing left to change. Merging the
  branch yourself or via a PR also works: `sync` notices and moves it to verification.
- **auto**: merged as soon as the gate passes. **Run the factory in its own clone**, because it
  fast-forwards `main` in the checkout it runs in. Set `pushRemote: "origin"` and pull from it in
  your own working copy.

Start in review mode. Switch to auto when the report shows a high survival rate and few rejects.

### Running it continuously

```bash
bun foundary run          # foreground; Ctrl-C once = finish running tickets, twice = quit now
bun foundary run --quiet  # same, without the agents' step-by-step output (the dashboard shows it)
bun foundary stop         # graceful stop from another shell
bun foundary pause        # stop taking new work (sensing and running tickets continue)
bun foundary resume
```

In tmux, or as a service:

```ini
# ~/.config/systemd/user/factory.service
[Unit]
Description=Software factory
[Service]
WorkingDirectory=/home/you/code/myapp-factory
ExecStart=/home/you/.bun/bin/bun foundary run
Restart=on-failure
Environment=PATH=/home/you/.bun/bin:/home/you/.local/bin:/usr/bin:/bin
[Install]
WantedBy=default.target
```

`systemctl --user enable --now factory` · logs: `journalctl --user -u factory -f`.
If you'd rather run on a schedule, `bun foundary run --once` from cron does one full cycle and
exits.

Only one loop runs per clone (`.foundary/loop.pid`). On restart, tickets that were claimed go
back to open.

### What a cycle does

1. **sync**: branches you merged → `verify`.
2. **sense**, when due (no snapshot yet, `snapshot.everyMerged` merges since the last one, or
   `everyMinutes` passed and there is something new: commits since the last snapshot, or merged
   tickets to verify): take a snapshot (your configured steps, git activity, screenshots and
   console errors). Run the sensors in parallel. Each files at most `maxNewPerSensorPerRound`
   tickets (priority ≤ 2, so yours at 3 always win) and verifies merged tickets: survived →
   `done`; regressed → reopened with what the sensor saw.
3. **triage**: the foreman splits features you added without `--accept` into tickets.
4. **dispatch**: highest priority first; tickets with overlapping `area`s never run at the same
   time. Each worker gets a fresh worktree and runs `worktreeSetup`.
5. **gate**: on failure, the *same* session is resumed with the gate output (warm context,
   cheaper) up to `gate.retries` times. Still failing → reopened with the failure in its notes.
   Before failing, the gate applies the linter's own safe fixes (`standards.fileFix`) and runs tests that
   timed out once more.
6. **merge or review**, then verification at the next snapshot. A merge rebases onto main first: a worker
   resolves any conflict, dependencies are reinstalled if main changed them, and the gate runs again. If that
   fails, the finished work is kept and the next attempt starts from it.
7. **monitor**: every `monitor.everyCompleted` merges, or daily.
8. **budget**: no new agent runs once `budget.dailyUsd` is spent today.

### Your routine

- `bun foundary status` shows what needs you (review, blocked, failed) and today's spend.
- **Use the app**, then add what you want: `bun foundary add "Let users export orders as CSV" --note "finance asked; monthly is enough"`.
  Add `--accept "…"` (repeatable) and `--area` to skip the foreman for small, clear things.
- **Blocked** tickets end with one question. Answer with `bun foundary note <id> "answer"`, then `bun foundary retry <id>`.
  A ticket a worker finds already done on main doesn't come to you: its sensor checks each criterion and the
  ticket is dropped. It blocks only if the sensor disagrees or can't check (budget spent, sensor off), if you
  wrote the ticket yourself, or if its own work had already landed and was sent back.
- Weekly: read `.foundary/reports/<date>.md`, and go through the monitor's proposals on the dashboard's
  **Improvements** page (dismiss each one once handled).

### The dashboard

`bun foundary ui` serves a dashboard at <http://localhost:4400>. If that port is taken, by another
project's dashboard for example, it uses the next free one and prints the address. `--port N` uses exactly
that port, or fails. It reads the
same state files as the CLI, so it works whether the loop runs in another terminal or not at all.

`bun foundary run` starts it for you if it isn't already up, as a separate process, so the page stays
open after you stop the loop from it and you can start another cycle there. Ctrl-C on that `run`
(or closing its terminal) closes the dashboard too, once the loop exits; one started with `bun foundary ui`
is left alone. Close it by hand with `bun foundary ui --stop`. A running dashboard is replaced when the
factory's code or `foundary.config.js` changes. To keep `run` from starting it, pass `--no-ui` or set `ui: { auto: false }`
in `foundary.config.js` (`ui.port` changes the port it tries first). Its output goes to `.foundary/ui.log`.

**Launch app** opens `ui.appUrl`. It is greyed out until something answers there, checked every few seconds.

- **Live**: each running agent with its log as it works (`.foundary/runs/`), and an activity feed.
- **Backlog**: open tickets in dispatch order. Drag a row to place it, or change its priority. The
  rule (`node_modules/foundary/lib/order.js`): tickets you placed keep their order; any other ticket goes just
  before the first placed ticket with a lower priority, or to the end. Changing a ticket's priority
  forgets where you placed it. The loop takes the first ticket in this order that has attempts left
  and whose area is free, from its next dispatch on.
- **Review**: accept or reject finished work with the diff in front of you; answer blocked tickets.
- **Improvements**: the monitor's proposals for you, and problems that keep coming back with the change that
  would stop them. Dismiss one once handled; it isn't raised again.
- **Board**, **Roadmap**, **Reports**, a command menu (Ctrl/⌘ K) and a new-ticket form (C).

The page updates over server-sent events (`GET /api/events`). Every change is a `POST` with a JSON
body; a `GET` never changes anything. The server listens on `127.0.0.1` only and refuses requests
from other hosts or origins. It has no login, so do not put it behind a proxy or tunnel.

---

## Reading the report (and what to turn)

| Signal | Means | Lever |
|---|---|---|
| **$ per survived change** | the number that matters | everything below |
| survival rate low | merging things that don't hold up | sharper acceptance criteria (foreman/sensor context); add snapshot steps so verification can see |
| asks per ticket high | tickets arrive without the context they need | monitor promotes answers; improve the sensor's or foreman's notes |
| repeated questions | same answer rediscovered across tickets | promoted into `.agents/context/*.md` automatically; check "Promotions — did they work?" |
| unanswered/partial asks | doc gaps | monitor files `docs` tickets for the scribe |
| gate failures by check | a rule agents don't know about up front | a line in `.agents/context/worker.md`, or make it a lint rule |
| tickets editing existing tests | brittle tests | garden tickets; tighten the test rules |
| source: many rejected / dupes | a noisy sensor | its `.agents/context/<sensor>.md`, lower `maxNewPerSensorPerRound` |
| cache hit rate | how much the atlas is paying off | it rises as the atlas grows |

---

## Command reference

`bun foundary help` lists everything. The main ones: `run [--once]`, `status`, `ui`, `add`, `review`,
`accept`, `reject`, `note`, `show`, `prioritize`, `drop`, `retry`, `ask [--human]`, `gate [--staged]`,
`snapshot`, `sense`, `triage`, `work <id>`, `monitor`, `report`, `tests report`, `merge-scribe`,
`pause`, `resume`, `stop`, `init`, `discover`.

---

## Things to know

- **Harnesses and assignments.** List the agent CLIs once, by name and exe, in `harness.harnesses` (Settings →
  Harnesses, saved to `foundary.settings.json`). The exe's name picks the provider: `claude.exe` → Claude Code,
  `agy.exe` → Antigravity, anything else → custom. Then `harness.assign` (Settings → Harness assignments) gives
  each kind of work a harness and its CLI args, e.g. `--model sonnet --effort high`: **coding** (code and
  planning), **visual** (`ux` tickets and tickets with `category: "visual"`) and **qa** (the sensors), plus
  optional entries for the foreman, gardener, monitor, scribe and each sensor (empty = its category's). A
  `--model`, `--effort` or `--mode` in the args replaces the factory's own; nothing else picks a model.
  QA work (qa and every sensor) may not use the coding harness: the factory refuses to start, and the Settings
  page refuses to save.
  `FACTORY_HARNESS=agy bun foundary run --once` forces one provider for every category.
- **Cost per harness.** A harness that reports its own cost (Claude Code) is taken at its word. One that doesn't
  (Antigravity bills a quota) is priced from its tokens with `harness.providers.<provider>.pricing` (USD per million
  tokens by model-name prefix, `*` for any other), so the daily budget, ticket costs and the report count both.
  Each run logs its provider, category, model and `costSource` (`reported`, `estimated` or `unpriced`); the report and
  dashboard break cost down by harness. Keep the Gemini rates current from ai.google.dev/pricing.
- **Harness & permissions.**
  Claude runs with `--permission-mode acceptEdits` and per-role shell allow-lists (`harness.bash` / `harness.allowWorker`);
  Antigravity runs with `--mode auto` (configurable via `harness.providers.agy.mode`) and enforces edit boundaries and the
  same per-role shell allow-lists via `.agents/hooks.json` (`node_modules/foundary/hooks/pre-command.js` checks each `run_command`).
  Headless agy in `accept-edits` refuses every command without an exact allow-rule, so agents there can't run tests.
  Each agent file's `tools:` lists agy's native tool names for its capabilities. `harness.skipPermissions: true` is for
  containers or VMs only.
- **Canonical agent files.** The runner reads `.agents/agents/<name>.md` (falling back to `.claude/agents/<name>.md`)
  and maps abstract `capabilities` and model `tier`s to the active provider. Antigravity discovers `.agents/agents/` natively,
  and `.claude/agents/` keeps thin Claude Code adapters so the same personas work interactively in both harnesses.
- **Final JSON contracts.** Sensors, foreman, workers and the monitor end with a JSON block that
  plain code parses and validates. Invalid tickets (no acceptance criteria, duplicates, over cap)
  are rejected and counted against their source.
- **Cost control** comes from the daily budget, flood caps, the scribe cache, gate retries on a
  resumed session, trimmed tool output (every line an agent reads costs tokens), and the monitor.
- **Tested against stubbed harnesses.** The queue, loop, gate, impact, dual-protocol hooks, atlas, cache, runner adapters and
  report are exercised by `bun run test` in the foundary repo. Run one `--once` cycle against your real CLI and read the
  first report before leaving it unattended.

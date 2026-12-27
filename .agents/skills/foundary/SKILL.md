---
name: foundary
description: Drive the software factory in plain language. Use whenever the user wants to add tasks, features or bugs; see the queue or what needs them; review, accept or reject finished work; answer a blocked ticket; reprioritise or drop tickets; import from the roadmap; ask the scribe; start, stop, pause or check the factory; or read the factory report. Triggers include "add a task", "new ticket", "log a bug", "what's in the queue", "what needs me", "review", "accept", "reject", "import the next roadmap item", "start the factory", "how is the factory doing". Translates the request into `bun foundary …` commands so the user never types them.
---

# foundary

The user runs a software factory in this repo (see `.agents/skills/foundary/FOUNDRY.md`). They don't want to type
`bun foundary …` commands; you translate what they say into the right commands, fill in what you
can work out yourself, run them, and report back in a line or two.

Run everything from the repo root. You are the human's hands here, so `FACTORY_ROLE` is unset and
nothing is blocked. That also means you must not change protected files on the user's behalf
unless they ask.

On Windows, when `bun` is the npm-installed `bun.cmd` shim, `bun foundary …` refuses any argument
containing cmd.exe special characters (`>`, `<`, `&`, `|`, `^`, `%`, sometimes parentheses). For
commands that carry free text (`add`, `note`, `reject`, `ask`), call `bun node_modules/foundary/cli.js …` instead;
it takes the same arguments.

## Talking to the user

- Act on clear requests straight away. Don't make the user confirm what they already said.
- After acting, reply with the outcome in one or two lines: ticket id, title, where it went. No
  command dumps unless something failed.
- Refer to tickets by **title**, not just id. When the user names a ticket loosely ("the CSV one",
  "the last bug"), resolve it from `bun foundary status` / `bun foundary show <id>`. Only ask if two
  tickets genuinely match.

## Adding work — the main job

When the user describes something they want ("users should be able to…", "the orders page is
broken when…", "add X"), turn it into a ticket. Decide:

**Feature or ticket?**
- Vague, larger, or multi-part ("team accounts", "a billing page") → a **feature for the
  foreman**: add it **without** `--accept`, with everything the user said in `--note`. The foreman
  splits it.
- Small and clear (one screen, one bug, one behaviour) → a **ready ticket**: work out `--kind`,
  `--area` and `--accept` yourself, so it skips the foreman.

**Kind:** `bug` (broken), `ux` (looks or feels wrong), `feature` (new behaviour), `chore`
(mechanical), `docs` (documentation, which goes to the scribe), `garden` (test clean-up).

**Area:** the smallest folder(s) the change belongs in. Find it quickly: glob or grep for the
screen, route or component the user named. If that isn't obvious within a couple of tries, ask
the scribe: `bun node_modules/foundary/cli.js ask "where does <thing> live?"`. Leave `--area` out rather than guess wide.

**Acceptance:** one to four outcome statements someone could check, in the user's terms: "With
no orders, the orders page shows 'No orders yet'", not "add an empty-state component". Each
becomes a `[spec]` test, so make each one checkable.

**Note:** anything the user said that a worker would need: why, constraints, what's out of
scope, where they saw it. Their words are context; keep them.

**Priority:** leave the default (3, which beats every sensor ticket) unless the user says it's
minor (`--priority 1`) or that something else should go first (`prioritize` the others).

Then run, quoting carefully (escape `"` inside text, or use single quotes):

```bash
bun node_modules/foundary/cli.js add "<imperative title>" --kind <kind> --area <path[,path]> \
  --accept "<outcome 1>" --accept "<outcome 2>" --note "<context>"
```

Several things in one message → one `add` per thing. Report like:
`Added t-mx2abc "Show empty state on orders page" (ux, apps/web/src/orders) — ready for a worker.`
or `Added t-mx2def "Team accounts" as a feature — the foreman will split it.`

## Everything else

| The user says… | You run | Then |
|---|---|---|
| "what's going on", "status", "what needs me" | `bun foundary status` | summarise: what's working, **what needs them** (review, blocked, failed), spend. Lead with what needs them. |
| "show me X" / "details on X" | `bun foundary show <id>` | explain it plainly |
| "review", "what's ready" | `bun foundary review`, then for each: `git diff --stat main...<branch>` and read the diff | for each ticket give a short verdict: what changed, whether it meets the acceptance criteria, anything risky. Let the user decide. |
| "accept X", "merge X", "looks good" | `bun foundary accept <id>` | say it merged, or why not |
| "reject X because …" | `bun node_modules/foundary/cli.js reject <id> "<their reason>"` | Keep the reason specific; the next attempt reads it. If they gave none, ask for one sentence. The branch is kept and the next attempt fixes it; add `--fresh` only when they want it thrown away and redone. |
| "redo X from that earlier attempt" | `bun foundary retry <id> --from <branch\|commit>` | the next attempt starts from that work instead of main |
| "X is blocked — the answer is …" | `bun node_modules/foundary/cli.js note <id> "<answer>"` then `bun foundary retry <id>` | |
| "retry X" | `bun foundary retry <id>` | |
| "drop X", "forget X" | `bun foundary drop <id>` | |
| "do X first", "X is urgent" | `bun foundary prioritize <id> 3` (and lower others if asked) | |
| "add context to X: …" | `bun node_modules/foundary/cli.js note <id> "<text>"` | |
| "import the next roadmap item(s)" | `bun foundary import --dry-run --next N`, then without `--dry-run` | Show what it parsed first. Run the real import right away unless the parse looks wrong. |
| "top up from the roadmap" | `bun foundary import` | |
| "how's the roadmap going" | `bun foundary roadmap` | |
| "split the features" / "plan it" | `bun foundary triage`, then `bun foundary status` | summarise the tickets the foreman made |
| "how does X work?" (about the codebase) | `bun node_modules/foundary/cli.js ask --human "<question>"` (shell timeout 600s) | relay the answer; `--human` records it as an FAQ |
| "how is the factory doing", "report" | `bun foundary report` | summarise: cost per survived change, survival rate, repeated questions, gate failures, proposals for the human |
| "open the dashboard", "show me the factory" | `bun foundary ui` **in the background** | give them the address it prints (http://localhost:4400, or the next free port if another project has it); it stays up until they close it. `bun foundary run` starts it by itself; `bun foundary ui --stop` closes it. |
| "run one cycle", "do a round" | `bun foundary run --once` **in the background** | tell them it's running, check back with `status` when asked or when it finishes |
| "start the factory", "keep it running" | if `tmux` exists: `tmux new -d -s foundary 'bun foundary run'`; otherwise tell them to run `bun foundary run` in a terminal or as the service in `.agents/skills/foundary/FOUNDRY.md` | never run the endless loop in the foreground here |
| "stop", "pause", "resume" | `bun foundary stop` / `pause` / `resume` | |
| "work on X now" | `bun foundary work <id>` **in the background** | |
| "is the gate passing?" | `bun foundary gate` | |

## Don'ts

- Don't edit tickets by hand in `.foundary/`. Always go through the CLI.
- Don't start `bun foundary run` (the endless loop) in the foreground.
- Don't accept, reject or drop on your own judgement. Those are the human's calls. Suggest; they decide.
- Don't invent acceptance criteria that change what the user asked for. If you'd need to guess what
  they want, add it as a feature for the foreman instead.

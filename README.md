# foundary

A software factory for your repo: agents that sense, plan, build and verify tickets, with the skills,
hooks, gate and dashboard they need. The code stays in `node_modules/foundary/`; what your repo owns
(agents, skills, context, config) is added to it.

## Install

Needs [Bun](https://bun.sh) and git. Run it at the root of the repository:

```
bun add --trust github:dannymc1990/foundary
bun foundary init --lite
```

`--trust` lets the install script run: Bun blocks those by default. Without it, `bun foundary init` does the same job.

> Don't use `bun add foundary`: that name on npm is a locked placeholder, not this package.

| Step | Adds |
| --- | --- |
| install | `.agents/agents`, `.agents/skills`, `.agents/context`, `.agents/hooks.json`, `.claude/agents`, `.claude/skills`, hooks in `.claude/settings.json`, `.foundary/` in `.gitignore` (created if there is none) |
| `bun foundary init` | the above if missing, plus `foundary.config.js`, the linter you pick and its config, `docs/`, the atlas folders, the `atlas` and `gate` scripts, and a pre-commit hook for the factory's own agents |

### Configure

`bun foundary init` writes `foundary.config.js` with every option in it, each with a comment and a type your
editor checks.

- `bun foundary init --lite` asks the app name and the main branch, and uses the defaults for the rest.
- `bun foundary init` asks those two, then goes through every option. Enter keeps the value shown, typing
  replaces it, Tab edits it. Shift+Tab goes back, Ctrl-D keeps all the rest, Esc cancels without changes.

A repo from before the rename can keep its `factory.config.js` and `factory.settings.json`: they are still read, unless
the new name is there too. To switch, rename the files; their contents are the same.

Run it again to keep the file or go through its current values. The defaults fit the repo: its main branch,
the linter it already has (else Biome), its test runner (Vitest or Jest, else `bun test`), and a typecheck
only with a `tsconfig.json`. Code standards and a `ROADMAP.md` you already have are used where they are;
`AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md` count as standards when a heading in them says so. The linter is installed,
with a starter config if there is none; `bun foundary init --linter` changes just that.

### Update

Remove it first, then add it again: `bun add` on its own keeps the commit in `bun.lock`.

```
bun remove foundary
bun add --trust github:dannymc1990/foundary
```

That is all: agent and skill files you haven't changed are brought up to date (commit them), and the rules the
factory itself relies on come from the package on every run. Files you adapted are kept and settings are merged;
`bun foundary init --force` replaces those with the new version's too. `.agents/context` is never replaced.
Nothing is added in CI, in git worktrees, or with `FOUNDARY_SKIP_POSTINSTALL=1`.

## Use

`bun foundary help` lists the commands. The guide is [FOUNDRY.md](.agents/skills/foundary/FOUNDRY.md).

## Develop

`bun install`, then `bun run test`. After changing a file in `.agents` or `.claude`, run `bun run kit`: it records
the new version, so later updates can tell an untouched copy from one a repo adapted. A rule that depends on how
the factory behaves goes in `lib/rules.js`, not in an agent or context file: those are the repo's once copied.

## License

[MIT](LICENSE)

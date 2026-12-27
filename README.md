# foundary

A software factory for your repo: agents that sense, plan, build and verify tickets, with the skills,
hooks, gate and dashboard they need. The code stays in `node_modules/foundary/`; what your repo owns
(agents, skills, context, config) is added to it.

## Install

Needs [Bun](https://bun.sh) and git. Run it at the root of the repository:

```
bun add --trust github:dannymc1990/foundary
bun factory init --lite
```

`--trust` lets the install script run: Bun blocks those by default. Without it, `bun factory init` does the same job.

> Don't use `bun add foundary`: that name on npm is a locked placeholder, not this package.

| Step | Adds |
| --- | --- |
| install | `.agents/agents`, `.agents/skills`, `.agents/context`, `.agents/hooks.json`, `.claude/agents`, `.claude/skills`, hooks in `.claude/settings.json` |
| `bun factory init` | the above if missing, plus `factory.config.js`, the linter you pick and its config, `docs/`, the atlas folders, the `atlas` and `gate` scripts, `.gitignore` entry and a pre-commit hook for the factory's own agents |

### Configure

`bun factory init` writes `factory.config.js` with every option in it, each with a comment and a type your
editor checks.

- `bun factory init --lite` asks the app name and the main branch, and uses the defaults for the rest.
- `bun factory init` asks those two, then goes through every option. Enter keeps the value shown, typing
  replaces it, Tab edits it. Shift+Tab goes back, Ctrl-D keeps all the rest, Esc cancels without changes.

Run it again to keep the file or go through its current values. The defaults fit the repo: its main branch,
the linter it already has (else Biome), its test runner (Vitest or Jest, else `bun test`), and a typecheck
only with a `tsconfig.json`. Code standards and a `ROADMAP.md` you already have are used where they are;
`AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md` count as standards when a heading in them says so. The linter is installed,
with a starter config if there is none; `bun factory init --linter` changes just that.

### Update

Remove it and add the commit you want. Bun can keep the old one if you only run `bun add` or `bun update`:

```
bun remove foundary
bun add --trust "github:dannymc1990/foundary#<commit>"
bun factory init --force
```

Files you already have are kept and settings are merged. After an update, `bun factory init --force`
replaces the agents and skills with the new version's; `.agents/context` is never replaced.
Nothing is added in CI, in git worktrees, or with `FOUNDARY_SKIP_POSTINSTALL=1`.

## Use

`bun factory help` lists the commands. The guide is [FOUNDRY.md](.agents/skills/factory/FOUNDRY.md).

## Develop

`bun install`, then `bun run test`.

## License

[MIT](LICENSE)

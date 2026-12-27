# foundary

A software factory for your repo: agents that sense, plan, build and verify tickets, with the skills,
hooks, gate and dashboard they need. The code stays in `node_modules/foundary/`; what your repo owns
(agents, skills, context, config) is added to it.

## Install

Needs [Bun](https://bun.sh) and git. Run it at the root of the repository:

```
bun add --trust git+ssh://git@github.com/dannymc1990/foundary.git
bun add -d @biomejs/biome typescript      # what the gate runs by default
bun factory init
```

`--trust` lets the install script run: Bun blocks those by default. Without it, `bun factory init` does the same job.

> Don't use `bun add foundary`: that name on npm is a locked placeholder, not this package.

| Step | Adds |
| --- | --- |
| install | `.agents/agents`, `.agents/skills`, `.agents/context`, `.agents/hooks.json`, `.claude/agents`, `.claude/skills`, hooks in `.claude/settings.json` |
| `bun factory init` | the above if missing, plus `factory.config.js`, `biome.json`, `docs/`, the atlas folders, the `atlas` and `gate` scripts, `.gitignore` entry and a pre-commit hook for the factory's own agents |

### Update

Remove it and add the commit you want. Bun can keep the old one if you only run `bun add` or `bun update`:

```
bun remove foundary
bun add --trust "git+ssh://git@github.com/dannymc1990/foundary.git#<commit>"
bun factory init --force
```

Files you already have are kept and settings are merged. After an update, `bun factory init --force`
replaces the agents and skills with the new version's; `.agents/context` is never replaced.
Nothing is added in CI, in git worktrees, or with `FOUNDARY_SKIP_POSTINSTALL=1`.

## Use

`bun factory help` lists the commands. The guide is [FOUNDRY.md](.agents/skills/factory/FOUNDRY.md).

## Develop

`bun install`, then `bun run test`.

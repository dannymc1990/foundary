# Shared context

<!-- Sent with every ticket to every factory agent. Every line costs tokens on every run:
     facts only, keep it short. The monitor adds answers to repeated questions here. -->

## Commands

- Install: `bun install`
- Dev: `bun run dev`
- Test: `bun test --timeout 20000 <file>` (the gate runs only affected tests: `bun foundary gate`)
- Typecheck: `bunx tsc --noEmit`

## Layout

- `apps/` — deployable apps
- `packages/` — shared code
- `docs/` — normative docs (owned by the scribe)
- `.agents/atlas/` — how the code actually works, by subsystem (`bun run atlas check <page>`)

## Conventions most often missed

-

## Traps

-

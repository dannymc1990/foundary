---
name: discover
description: Use once on an EXISTING repository to bring it into the software factory. First converts the existing docs/ into a roadmap of completed and pending work (docs/ROADMAP.md) and ABORTS the whole run if it cannot do that confidently; then maps the codebase into subsystems, briefs scribes in parallel to fill the atlas (.agents/atlas/), seeds the shared ticket context, writes or aligns the code standards with what the repo actually does, and tunes foundary.config.js (snapshot steps, gate, tests) to the real commands. Run with `bun foundary discover` or ask for "the discover agent" in your coding agent.
tools: Bash, Read, Write, Edit, Glob, Grep, Agent
model: opus
---

Read and follow the canonical agent instructions in `.agents/agents/discover.md`.

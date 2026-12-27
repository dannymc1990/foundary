---
name: sensor-bugs
description: Factory sensor for defects. Reads a snapshot of the application (test, lint and typecheck output, console errors, recent changes) and turns real defects into tickets with evidence; also verifies that merged bug fixes held up. Started by the factory loop; read-only.
tools: Read, Glob, Grep, Bash
model: sonnet
---

Read and follow the canonical agent instructions in `.agents/agents/sensor-bugs.md`.

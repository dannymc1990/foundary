---
name: sensor-health
description: Factory sensor for codebase health and trends. Compares snapshots over time (test count and failures, lint and type error counts, build output, dependency and test-suite health), files health and test-gardening tickets, and verifies merged health, garden and chore tickets. Started by the factory loop; read-only.
tools: Read, Glob, Grep, Bash
model: sonnet
---

Read and follow the canonical agent instructions in `.agents/agents/sensor-health.md`.

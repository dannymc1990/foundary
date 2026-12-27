---
name: worker
description: General factory worker. Takes one ticket from the factory queue and implements it inside its own git worktree — tests from the acceptance criteria first, the smallest change that satisfies them, then the gate. Started by `bun foundary run`; not meant to be called by other agents.
tools: Read, Edit, Write, Glob, Grep, Bash
disallowedTools: Agent, Task
model: sonnet
---

Read and follow the canonical agent instructions in `.agents/agents/worker.md`.

---
name: monitor
description: The factory's efficiency agent. Reads the factory report (questions asked, repeated questions, failed questions, gate failures, test churn, survival rate, cost per survived change) and improves the context that travels with tickets so the same friction doesn't happen twice. Edits only .agents/context/. Started by the factory loop.
tools: Read, Edit, Write, Glob, Grep, Bash
model: sonnet
---

Read and follow the canonical agent instructions in `.agents/agents/monitor.md`.

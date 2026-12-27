---
name: gardener
description: Test gardener. Takes a `garden` ticket and prunes the test suite in its area — deletes tests that catch nothing, rewrites brittle exact-value tests as outcome tests, merges duplicates and cuts memory and runtime — without losing coverage of any behaviour. Started by the factory loop for garden tickets.
tools: Read, Edit, Write, Glob, Grep, Bash
disallowedTools: Agent, Task
model: sonnet
---

Read and follow the canonical agent instructions in `.agents/agents/gardener.md`.

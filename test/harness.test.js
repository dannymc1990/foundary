// Harness-agnostic runner, config migration, and dual-protocol hook tests (Claude Code & Antigravity).
// Run with: bun test ./test/harness.test.js
import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { parseHookInput, resolveHookPath } from "../hooks/protocol";
import { categoryFor, checkHarness, defaults, normalizeHarness, providerFromBin, resolveHarness, splitArgs, ticketHarness } from "../lib/config";
import { agyToolsFor, buildCommand, loadAgent, parseStreamEvent } from "../lib/runner";
import { repoRoot } from "../lib/util";

test("loadAgent loads canonical harness-agnostic definitions from .agents/agents/", () => {
  const worker = loadAgent("worker");
  expect(worker.sourceDir).toBe(".agents/agents");
  expect(worker.tier).toBe("balanced");
  expect(worker.tools).toEqual(["Read", "Edit", "Write", "Glob", "Grep", "Bash"]);
  expect(worker.disallowed).toEqual(["Agent", "Task"]);
  expect(worker.body).toContain("# worker");

  const scribe = loadAgent("scribe");
  expect(scribe.tier).toBe("fast");
  expect(scribe.effort).toBe("high");
  expect(scribe.tools).toContain("Skill");
});

test("every canonical agent grants Antigravity the native tools its capabilities name (else agy runs read-only)", () => {
  const dir = join(repoRoot(), ".agents/agents");
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".md"))) {
    const def = loadAgent(f.replace(/\.md$/, ""));
    if (!def.capabilities.length) continue;
    expect({ agent: def.name, tools: def.agyTools }).toEqual({ agent: def.name, tools: agyToolsFor(def.capabilities, def.disallowedCapabilities) });
  }
  expect(loadAgent("worker").agyTools).toEqual(expect.arrayContaining(["edit_file", "write_file", "run_command"]));
});

/** defaults with one slot (category or agent) assigned to a harness and its args */
function assigned(slots) {
  const cfg = structuredClone(defaults);
  for (const [slot, [harness, args = ""]] of Object.entries(slots)) cfg.harness.assign[slot] = { harness, args };
  return cfg;
}

test("buildCommand builds native Claude Code CLI args, model and effort from the assignment's args", () => {
  const cfg = assigned({ coding: ["Claude", "--model sonnet --effort high"] });
  cfg.harness.allowWorker = ["Bash(git rebase:*)"];
  const def = loadAgent("worker", cfg);
  const cmd = buildCommand(cfg, "worker", def, "worker", "Fix the bug", { resume: "sess-1" });

  expect(cmd.provider).toBe("claude");
  expect(cmd.args[0]).toBe("claude");
  expect(cmd.args).toContain("--append-system-prompt");
  expect(cmd.args).toContain("--model");
  expect(cmd.args[cmd.args.indexOf("--model") + 1]).toBe("sonnet");
  expect(cmd.args.filter((a) => a === "--model")).toHaveLength(1);
  expect(cmd.args[cmd.args.indexOf("--effort") + 1]).toBe("high");
  expect(cmd.model).toBe("sonnet");
  expect(cmd.args).toContain("--resume");
  expect(cmd.args[cmd.args.indexOf("--resume") + 1]).toBe("sess-1");
  expect(cmd.args).toContain("--permission-mode");
  expect(cmd.args).toContain("acceptEdits");
  expect(cmd.args).toContain("Bash(git rebase:*)");
  expect(cmd.args).toContain("--disallowedTools");
  expect(cmd.args).toContain("Agent");
  expect(cmd.stdin).toBe("Fix the bug");
});

test("buildCommand builds native Antigravity (agy) CLI args with --agent, --model, --effort and --mode", () => {
  const cfg = assigned({ scribe: ["Antigravity", "--model gemini-4-neon-low"] });
  const def = loadAgent("scribe", cfg);
  const cmd = buildCommand(cfg, "scribe", def, "scribe", "Where does terrain live?", { resume: "conv-9" });

  expect(cmd.provider).toBe("agy");
  expect(cmd.args[0]).toBe("agy");
  expect(cmd.args).toContain("--agent");
  expect(cmd.args[cmd.args.indexOf("--agent") + 1]).toBe("scribe");
  expect(cmd.args).toContain("--model");
  expect(cmd.args[cmd.args.indexOf("--model") + 1]).toBe("gemini-4-neon-low");
  expect(cmd.args).toContain("--effort");
  expect(cmd.args[cmd.args.indexOf("--effort") + 1]).toBe("high");
  expect(cmd.args).toContain("--resume");
  expect(cmd.args[cmd.args.indexOf("--resume") + 1]).toBe("conv-9");
  expect(cmd.args).toContain("--mode");
  expect(cmd.args[cmd.args.indexOf("--mode") + 1]).toBe("auto");
  // agy's -p takes the prompt as its value, so the prompt goes on stdin as a stream-json user message
  expect(cmd.args).not.toContain("-p");
  expect(cmd.args[cmd.args.indexOf("--input-format") + 1]).toBe("stream-json");
  expect(cmd.args[cmd.args.indexOf("--output-format") + 1]).toBe("stream-json");
  expect(JSON.parse(cmd.stdin)).toEqual({
    event: "user",
    message: { role: "user", content: "Where does terrain live?" },
  });
});

test("agy gets the instructions in its prompt when the folder it runs in has no agent definition", () => {
  const cfg = assigned({ coding: ["Antigravity", ""] });
  const def = loadAgent("worker", cfg);
  const at = (cwd) => buildCommand(cfg, "worker", def, "worker", "Fix the bug", { cwd });
  // a worktree of a main that doesn't have .agents/agents yet: --agent worker would be an unknown agent
  const bare = at(import.meta.dir);
  expect(bare.args).not.toContain("--agent");
  expect(bare.stdin).toContain("# worker");
  expect(bare.stdin).toContain("Fix the bug");
  expect(at(repoRoot()).args).toContain("--agent");
});

test("an --effort or --mode in the args replaces the agent's frontmatter effort and agy's default mode", () => {
  const cfg = assigned({ coding: ["Antigravity", '--effort low --mode=plan --label "two words"'] });
  const cmd = buildCommand(cfg, "scribe", loadAgent("scribe", cfg), "scribe", "Hi");
  expect(cmd.args.filter((a) => a === "--effort")).toHaveLength(1);
  expect(cmd.args[cmd.args.indexOf("--effort") + 1]).toBe("low");
  expect(cmd.args).not.toContain("--mode");
  expect(cmd.args).toContain("--mode=plan");
  expect(cmd.args).toContain("two words");
  expect(cmd.model).toBeUndefined(); // no --model and frontmatter "inherit": the CLI's own default
  expect(splitArgs(` --a 'b c'  d `)).toEqual(["--a", "b c", "d"]);
});

test("buildCommand supports custom harness commands", () => {
  const cfg = assigned({ coding: ["Mine", "--role {agent} --dir {cwd}"] });
  cfg.harness.harnesses.push({ name: "Mine", exe: "my-agent" });
  const def = loadAgent("worker", cfg);
  const cmd = buildCommand(cfg, "worker", def, "worker", "Implement feature", { cwd: "/tmp/repo" });

  expect(cmd.args).toEqual(["my-agent", "--role", "worker", "--dir", "/tmp/repo"]);
  expect(cmd.stdin).toContain("# worker");
  expect(cmd.stdin).toContain("Implement feature");
});

test("parseStreamEvent handles both Claude Code and Antigravity stream-json events", () => {
  const claudeStep = parseStreamEvent("claude", {
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/main.js" } }] },
  });
  expect(claudeStep.steps).toEqual([{ kind: "tool", tool: "Read", text: "src/main.js", sub: false }]);

  const claudeResult = parseStreamEvent("claude", {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "done",
    session_id: "c-1",
    total_cost_usd: 0.42,
    num_turns: 3,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 },
  });
  expect(claudeResult.result).toMatchObject({ ok: true, text: "done", sessionId: "c-1", costUsd: 0.42, turns: 3 });

  const agyStep = parseStreamEvent("agy", {
    event: "step_update",
    toolCall: { name: "edit_file", args: { Path: "src/config.js" } },
  });
  expect(agyStep.steps).toEqual([{ kind: "tool", tool: "edit_file", text: "src/config.js", sub: false }]);

  // the shape agy actually streams: step_update with tool_info and fragmented text_delta
  const st = {};
  const su = (step_update) => parseStreamEvent("agy", { event: "step_update", step_update }, st).steps;
  const cmd = { name: "run_command", parameters: { CommandLine: "git status --short" } };
  expect(su({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: cmd })).toEqual([
    { kind: "tool", tool: "run_command", text: "git status --short", sub: false },
  ]);
  expect(
    su({ step_index: 2, state: "DONE", step_type: "tool", tool_info: { ...cmd, output: "Command exited with code 1.\n\nCommand output:\nfatal: bad" } }),
  ).toEqual([{ kind: "error", tool: "run_command", text: "fatal: bad", sub: false }]);
  expect(su({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "Looking at " })).toEqual([]);
  expect(su({ step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "the menu." })).toEqual([
    { kind: "text", text: "Looking at the menu.", sub: false },
  ]);

  const agyResult = parseStreamEvent("agy", {
    event: "result",
    result: {
      status: "SUCCESS",
      response: "finished",
      conversation_id: "conv-42",
      num_turns: 4,
      usage: { input_tokens: 200, output_tokens: 40 },
    },
  });
  expect(agyResult.result).toMatchObject({
    ok: true,
    text: "finished",
    sessionId: "conv-42",
    turns: 4,
    usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
});

test("normalizeHarness migrates legacy claude config block cleanly", () => {
  const migrated = normalizeHarness({
    claude: {
      bin: "/opt/claude",
      skipPermissions: true,
      models: { worker: "sonnet" },
      allowWorker: ["Bash(git rebase:*)"],
    },
  });
  expect(migrated.claude).toBeUndefined();
  expect(migrated.harness.skipPermissions).toBe(true);
  expect(migrated.harness.allowWorker).toEqual(["Bash(git rebase:*)"]);
  expect(migrated.harness.providers.claude.bin).toBe("/opt/claude");
  expect(migrated.harness.providers.claude.models).toEqual({ worker: "sonnet" });
});

test("hook protocol parser handles both Claude Code and Antigravity payloads and Windows paths", () => {
  const claude = parseHookInput(
    JSON.stringify({
      cwd: "/repo",
      tool_input: { file_path: "src/a.js", old_string: "x", new_string: "// biome-ignore" },
    }),
  );
  expect(claude.protocol).toBe("claude");
  expect(claude.filePath).toBe("src/a.js");
  expect(claude.added).toContain("biome-ignore");

  const agy = parseHookInput(
    JSON.stringify({
      hookEventName: "PreToolUse",
      cwd: "C:\\code\\repo",
      toolCall: {
        id: "t1",
        name: "edit_file",
        args: { Path: "C:\\code\\repo\\.agents\\hooks.json", Target: "a", Replacement: "b" },
      },
    }),
  );
  expect(agy.protocol).toBe("agy");
  expect(agy.filePath).toBe("C:\\code\\repo\\.agents\\hooks.json");
  expect(agy.added).toBe("b");
  expect(agy.removed).toBe("a");

  const resolved = resolveHookPath(repoRoot(), join(repoRoot(), ".agents", "hooks.json"));
  expect(resolved.rel).toBe(".agents/hooks.json");
});

test("pre-edit hook enforces protected paths and suppressions under both Claude Code and Antigravity", () => {
  const root = repoRoot();
  const hook = join(root, "hooks", "pre-edit.js");
  const runHook = (payload, role = "worker") =>
    Bun.spawnSync(["bun", hook], {
      cwd: root,
      env: { ...process.env, FACTORY_ROLE: role },
      stdin: new TextEncoder().encode(JSON.stringify(payload)),
      stdout: "pipe",
      stderr: "pipe",
    });

  // Antigravity: worker editing protected .agents/ file -> exit 0 + JSON deny
  const agyProtected = runHook({
    hookEventName: "PreToolUse",
    cwd: root,
    toolCall: { name: "edit_file", args: { Path: join(root, ".agents", "hooks.json"), Replacement: "{}" } },
  });
  expect(agyProtected.exitCode).toBe(0);
  const agyDecision = JSON.parse(new TextDecoder().decode(agyProtected.stdout));
  expect(agyDecision.decision).toBe("deny");
  expect(agyDecision.reason).toContain("protected path");

  // Antigravity: read-only sensor attempting any edit -> exit 0 + JSON deny
  const agyReadonly = runHook(
    {
      hookEventName: "PreToolUse",
      cwd: root,
      toolCall: { name: "edit_file", args: { Path: join(root, "src", "main.js"), Replacement: "x" } },
    },
    "sensor",
  );
  expect(agyReadonly.exitCode).toBe(0);
  expect(JSON.parse(new TextDecoder().decode(agyReadonly.stdout)).decision).toBe("deny");

  // Claude Code: worker editing protected .claude/ file -> exit 2 + stderr message
  const claudeProtected = runHook({
    cwd: root,
    tool_input: { file_path: ".claude/settings.json", new_string: "{}" },
  });
  expect(claudeProtected.exitCode).toBe(2);
  expect(new TextDecoder().decode(claudeProtected.stderr)).toContain("protected path");

  // Antigravity: worker adding allowed code -> exit 0 + {}
  const agyAllowed = runHook({
    hookEventName: "PreToolUse",
    cwd: root,
    toolCall: { name: "edit_file", args: { Path: join(root, "src", "main.js"), Target: "a", Replacement: "b" } },
  });
  expect(agyAllowed.exitCode).toBe(0);
  expect(JSON.parse(new TextDecoder().decode(agyAllowed.stdout))).toEqual({});

  // Interactive session (no FACTORY_ROLE): allowed for both protocols
  const interactive = Bun.spawnSync(["bun", hook], {
    cwd: root,
    env: { ...process.env, FACTORY_ROLE: "" },
    stdin: new TextEncoder().encode(
      JSON.stringify({
        hookEventName: "PreToolUse",
        cwd: root,
        toolCall: { name: "edit_file", args: { Path: join(root, ".agents", "hooks.json"), Replacement: "{}" } },
      }),
    ),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(interactive.exitCode).toBe(0);
  expect(JSON.parse(new TextDecoder().decode(interactive.stdout))).toEqual({});
});

test("each category runs on the harness assigned to it, an agent's own assignment first", () => {
  const cfg = assigned({ "sensor-ux": ["Antigravity", "--model gemini-4-neon-high"], qa: ["Antigravity", "--model gemini-4-neon-low"] });
  cfg.harness.harnesses = [
    { name: "Claude", exe: "C:\\Users\\me\\.local\\bin\\claude.exe" },
    { name: "Antigravity", exe: '"C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe"' },
  ];
  expect(resolveHarness(cfg, "coding")).toMatchObject({ name: "Claude", provider: "claude", bin: "C:\\Users\\me\\.local\\bin\\claude.exe" });
  expect(resolveHarness(cfg, "qa")).toMatchObject({ name: "Antigravity", provider: "agy", bin: "C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe" });
  expect(resolveHarness(cfg, "qa", "sensor-ux").args).toEqual(["--model", "gemini-4-neon-high"]);
  expect(resolveHarness(cfg, "qa", "sensor-bugs").args).toEqual(["--model", "gemini-4-neon-low"]); // unassigned: its category's
  expect(providerFromBin("/usr/local/bin/Antigravity")).toBe("agy");
  expect(providerFromBin("D:/tools/other-agent.cmd")).toBe("custom");

  expect(categoryFor("sensor-ux")).toBe("qa");
  expect(categoryFor("sensor-bugs")).toBe("qa");
  expect(categoryFor("foreman")).toBe("coding");
  expect(categoryFor("worker", { kind: "bug" })).toBe("coding");
  expect(categoryFor("worker", { kind: "ux" })).toBe("visual");
  expect(categoryFor("worker", { kind: "feature", category: "visual" })).toBe("visual");

  const def = loadAgent("worker", cfg);
  const visual = buildCommand(cfg, "worker", def, "worker", "Paint the menu", { category: "visual" });
  expect(visual).toMatchObject({ provider: "agy", category: "visual" });
  expect(visual.args[0]).toBe("C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe");
  expect(buildCommand(cfg, "worker", def, "worker", "Fix it").args[0]).toBe("C:\\Users\\me\\.local\\bin\\claude.exe");
});

test("QA work may not run on the coding & logic harness, and every assignment names a listed harness", () => {
  const h = (qaExe, extra = {}) => ({
    harnesses: [
      { name: "Claude", exe: "C:/bin/claude.exe" },
      { name: "QA", exe: qaExe },
    ],
    assign: { coding: { harness: "Claude", args: "" }, visual: { harness: "QA", args: "" }, qa: { harness: "QA", args: "" }, ...extra },
  });
  expect(() => checkHarness(h("C:/other/agy.exe"))).not.toThrow();
  expect(() => checkHarness(h("C:/bin/claude.exe"))).toThrow("cannot run on the same harness");
  expect(() => checkHarness(h("D:/elsewhere/Claude.EXE"))).toThrow("cannot run on the same harness");
  expect(() => checkHarness(h("C:/other/agy.exe", { "sensor-ux": { harness: "Claude", args: "" } }))).toThrow("UX sensor");
  expect(() => checkHarness(h("C:/other/agy.exe", { foreman: { harness: "Nope", args: "" } }))).toThrow("not in harness.harnesses");
  expect(() => checkHarness(h("C:/other/agy.exe", { qa: null }))).toThrow("harness.assign.qa");
  expect(() => checkHarness(h(""))).toThrow("needs a name and an exe");
});

test("ticketHarness names the harness category a ticket's work runs on, for listing it", () => {
  const t = (kind, category) => ({ kind, category });
  expect(ticketHarness(t("feature", "visual"))).toBe("visual");
  expect(ticketHarness(t("ux"))).toBe("visual");
  expect(ticketHarness(t("feature"))).toBe("coding");
  expect(ticketHarness(t("garden", "visual"))).toBe("visual");
  expect(ticketHarness(t("docs", "visual"))).toBe("coding"); // the scribe works docs tickets
});

test("[spec] Claude agents run without the user's own setup and on the 5-minute cache, unless the settings say otherwise", () => {
  const def = loadAgent("worker");
  const build = (claude, args = "") => {
    const cfg = assigned({ coding: ["Claude", args] });
    Object.assign(cfg.harness.providers.claude, claude);
    return buildCommand(cfg, "worker", def, "worker", "Fix it");
  };
  const std = build({});
  expect(std.args[std.args.indexOf("--setting-sources") + 1]).toBe("project");
  expect(std.args).toContain("--strict-mcp-config");
  expect(std.env).toEqual({ CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" });

  const own = build({ userSetup: true, cacheTtl: "auto" });
  expect(own.args).not.toContain("--setting-sources");
  expect(own.args).not.toContain("--strict-mcp-config");
  expect(own.env).toEqual({});

  const typed = build({}, "--setting-sources user,project").args;
  expect(typed.filter((a) => a === "--setting-sources")).toHaveLength(1);
  expect(typed[typed.indexOf("--setting-sources") + 1]).toBe("user,project");
});

test("the Claude setup and cache options leave Antigravity's command alone", () => {
  const cmd = buildCommand(assigned({ coding: ["Antigravity"] }), "worker", loadAgent("worker"), "worker", "Fix it");
  expect(cmd.provider).toBe("agy");
  expect(cmd.args).not.toContain("--setting-sources");
  expect(cmd.args).not.toContain("--strict-mcp-config");
  expect(cmd.env ?? {}).toEqual({});
});

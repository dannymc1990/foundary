// Harness-agnostic headless agent runner.
// Loads canonical agent definitions from `.agents/agents/<name>.md` (falling back to `.claude/agents/<name>.md`)
// and runs them through the harness assigned to the agent, else to its category (coding, visual or qa: see
// config.js HARNESS_SLOTS), with that assignment's CLI args:
// `claude` (Claude Code CLI), `agy` (Antigravity CLI), or `custom`.
import { existsSync } from "node:fs";
import { join } from "node:path";

import { categoryFor, flagValue, hasFlag, resolveHarness } from "./config";
import { runCost } from "./pricing";
import { event } from "./metrics";
import { openRun } from "./runs";
import { asList, parseFrontmatter, readText, repoRoot, stateDir } from "./util";

const CAPABILITY_TO_CLAUDE_TOOLS = {
  read: ["Read"],
  edit: ["Edit"],
  write: ["Write"],
  search: ["Glob", "Grep"],
  shell: ["Bash"],
  skill: ["Skill"],
  subagent: ["Agent", "Task"],
};

// Antigravity reads an agent's own `tools:` frontmatter (native names) when started with --agent, and an
// agent without one gets a small read-only default. Search folds into read_file; skill and subagent have no
// grantable equivalent. Each .agents/agents/*.md keeps `tools:` equal to agyToolsFor(its capabilities).
const CAPABILITY_TO_AGY_TOOLS = {
  read: ["read_file"],
  edit: ["edit_file"],
  write: ["write_file"],
  search: ["read_file"],
  shell: ["run_command", "manage_task"],
};

/** The Antigravity native tool names an agent's capabilities grant, minus any disallowed capability. */
export function agyToolsFor(caps, disallowedCaps = []) {
  const deny = new Set(disallowedCaps.map((c) => String(c).toLowerCase()));
  const out = [];
  for (const c of caps) {
    const key = String(c).toLowerCase();
    if (deny.has(key)) continue;
    for (const t of CAPABILITY_TO_AGY_TOOLS[key] ?? []) if (!out.includes(t)) out.push(t);
  }
  return out;
}

function expandCapabilities(caps) {
  const out = [];
  for (const c of caps) {
    const mapped = CAPABILITY_TO_CLAUDE_TOOLS[String(c).toLowerCase()];
    if (mapped) {
      for (const t of mapped) if (!out.includes(t)) out.push(t);
    } else if (c && !out.includes(c)) {
      out.push(c);
    }
  }
  return out;
}

/**
 * @typedef {{
 *   name: string;
 *   path: string;
 *   sourceDir: string;
 *   model?: string;
 *   tier?: string;
 *   effort?: string;
 *   capabilities: string[];
 *   disallowedCapabilities: string[];
 *   tools: string[];
 *   disallowed: string[];
 *   agyTools: string[];
 *   body: string;
 * }} AgentDef
 */

export function loadAgent(name, cfg = null) {
  const root = repoRoot();
  const primaryDir = cfg?.harness?.agentsDir ?? ".agents/agents";
  const candidates = [primaryDir, ".agents/agents", ".claude/agents"].filter((d, i, arr) => d && arr.indexOf(d) === i);
  let chosenPath = null;
  let sourceDir = primaryDir;
  for (const dir of candidates) {
    const p = join(root, dir, `${name}.md`);
    if (existsSync(p)) {
      chosenPath = p;
      sourceDir = dir;
      break;
    }
  }
  if (!chosenPath) throw new Error(`agent not found: ${join(root, primaryDir, `${name}.md`)}`);
  const src = readText(chosenPath);
  const { data, body } = parseFrontmatter(src);
  const capabilities = asList(data.capabilities);
  const disallowedCapabilities = asList(data.disallowedCapabilities);
  const explicitTools = asList(data.tools);
  const explicitDisallowed = asList(data.disallowedTools);
  return {
    name,
    path: chosenPath,
    sourceDir,
    model: data.model,
    tier: data.tier,
    effort: data.effort,
    capabilities,
    disallowedCapabilities,
    // capabilities win: in a canonical file `tools:` holds Antigravity's native names (see CAPABILITY_TO_AGY_TOOLS)
    tools: capabilities.length ? expandCapabilities(capabilities) : explicitTools,
    disallowed: disallowedCapabilities.length ? expandCapabilities(disallowedCapabilities) : explicitDisallowed,
    agyTools: capabilities.length ? explicitTools : [],
    body,
  };
}

export function roleOf(agent) {
  if (agent.startsWith("sensor")) return "sensor";
  if (agent === "gardener") return "worker";
  if (agent === "foreman") return "readonly";
  return agent;
}

/**
 * The model an agent runs on: `--model` in its harness assignment's args, else a per-agent override in
 * harness.models, else its frontmatter `model` (unless "inherit"). Undefined = the harness CLI's default.
 */
export function resolveModel(cfg, agent, def, category = categoryFor(agent)) {
  const { harness, providerConfig, args } = resolveHarness(cfg, category, agent);
  const fromArgs = flagValue(args, "--model");
  if (fromArgs) return fromArgs;
  const direct = providerConfig.models?.[agent] ?? harness.models?.[agent];
  if (direct && direct !== "inherit") return direct;
  if (def.model && def.model !== "inherit") return def.model;
  return undefined;
}

/**
 * Build the CLI argv and stdin prompt for a given harness provider. The assignment's args (harness.assign)
 * are appended as typed; a --model, --effort or --mode among them replaces the one the factory would add.
 * Exported so tests can verify command construction without spawning a real CLI.
 */
export function buildCommand(cfg, agent, def, role, prompt, opts = {}) {
  const category = opts.category ?? categoryFor(agent);
  const { provider, harness, providerConfig, bin, args: extra } = resolveHarness(cfg, category, agent);
  const model = resolveModel(cfg, agent, def, category);
  const maxTurns = opts.maxTurns ?? harness.maxTurns?.[role] ?? harness.maxTurns?.[agent] ?? 40;
  const own = (flag) => hasFlag(extra, flag);

  if (provider === "claude") {
    const args = [bin, "-p", "--output-format", "stream-json", "--verbose"];
    args.push("--append-system-prompt", def.body);
    args.push("--max-turns", String(maxTurns));
    if (model && !own("--model")) args.push("--model", model);
    if (opts.resume) args.push("--resume", opts.resume);
    if (def.disallowed.length) args.push("--disallowedTools", ...def.disallowed);
    if (!providerConfig.userSetup) {
      if (!own("--setting-sources")) args.push("--setting-sources", "project");
      if (!own("--strict-mcp-config")) args.push("--strict-mcp-config");
    }
    if (harness.skipPermissions) {
      args.push("--dangerously-skip-permissions");
    } else {
      const allowed = def.tools.filter((t) => t !== "Bash");
      if (def.tools.includes("Bash")) allowed.push(...(harness.bash?.[role] ?? harness.bash?.[agent] ?? []));
      if (role === "worker") allowed.push(...(harness.allowWorker ?? []));
      args.push("--permission-mode", "acceptEdits");
      if (allowed.length) args.push("--allowedTools", ...allowed);
    }
    args.push(...extra);
    const ttl = providerConfig.cacheTtl;
    const env = ttl && ttl !== "auto" ? { CLAUDE_CODE_PROMPT_CACHE_TTL: ttl } : {};
    return { provider, category, args, stdin: prompt, model, env };
  }

  if (provider === "agy") {
    // agy's -p/--print takes the prompt as its value (it is not a switch as in claude), and prompts can
    // outgrow the Windows command line, so send it on stdin as one stream-json "user" message instead.
    const args = [bin, "--input-format", "stream-json", "--output-format", "stream-json"];
    // agy looks the agent up in the folder it runs in. A worktree only holds what is committed, so when the
    // definitions aren't on main yet, send the instructions in the prompt instead of failing to start.
    const useAgentFlag = def.sourceDir === ".agents/agents" && (!opts.cwd || existsSync(join(opts.cwd, def.sourceDir, `${agent}.md`)));
    if (useAgentFlag) args.push("--agent", agent);
    if (model && !own("--model")) args.push("--model", model);
    if (def.effort && !own("--effort")) args.push("--effort", def.effort);
    if (opts.resume) args.push("--resume", opts.resume);
    if (harness.timeoutMs) args.push("--print-timeout", `${Math.ceil(harness.timeoutMs / 1000)}s`);
    if (providerConfig.sandbox && !own("--sandbox")) args.push("--sandbox");
    if (harness.skipPermissions) {
      args.push("--dangerously-skip-permissions");
    } else if (!own("--mode")) {
      args.push("--mode", providerConfig.mode ?? "auto");
    }
    args.push(...extra);
    const content = useAgentFlag ? prompt : `${def.body.trim()}\n\n---\n\n${prompt}`;
    const stdin = `${JSON.stringify({ event: "user", message: { role: "user", content } })}\n`;
    return { provider, category, args, stdin, model };
  }

  if (provider === "custom") {
    if (!providerConfig.command) throw new Error("a custom harness needs an exe: add it under harness.harnesses");
    const vars = {
      "{agent}": agent,
      "{agentFile}": def.path,
      "{model}": model ?? "",
      "{cwd}": opts.cwd ?? repoRoot(),
      "{resume}": opts.resume ?? "",
    };
    const sub = (s) => Object.entries(vars).reduce((acc, [k, v]) => acc.replaceAll(k, v), String(s));
    const rawArgs = extra;
    const usesAgentFile = rawArgs.some((a) => String(a).includes("{agentFile}"));
    const args = [providerConfig.command, ...rawArgs.map(sub).filter(Boolean)];
    const stdin = usesAgentFile ? prompt : `${def.body.trim()}\n\n---\n\n${prompt}`;
    return { provider, category, args, stdin, model };
  }

  throw new Error(`unknown harness provider: "${provider}" (expected "claude", "agy", or "custom")`);
}

/**
 * Parse one NDJSON event line from either Claude Code or Antigravity `stream-json` output.
 * Returns normalized progress steps (for console + live dashboard) and/or a final result object.
 */
export function parseStreamEvent(provider, ev, state = {}) {
  const steps = [];
  let result = null;

  if (!ev || typeof ev !== "object") return { steps, result };

  // Claude Code stream-json format
  if (ev.type === "result" && ("subtype" in ev || "is_error" in ev || "total_cost_usd" in ev)) {
    const usage = ev.usage ?? {};
    result = {
      ok: !ev.is_error && ev.subtype === "success",
      text: typeof ev.result === "string" ? ev.result : "",
      sessionId: ev.session_id,
      costUsd: Number(ev.total_cost_usd) || 0,
      turns: Number(ev.num_turns) || 0,
      error: ev.subtype && ev.subtype !== "success" ? ev.subtype : ev.is_error ? "error" : undefined,
      usage: {
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      },
    };
    return { steps, result };
  }

  if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
    const sub = !!ev.parent_tool_use_id;
    for (const block of ev.message.content) {
      if (block.type === "text" && block.text?.trim()) {
        steps.push({ kind: "text", text: oneLine(block.text), sub });
      } else if (block.type === "tool_use") {
        steps.push({ kind: "tool", tool: block.name, text: toolHintRaw(block.input), sub });
      }
    }
    return { steps, result };
  }

  if (ev.type === "user" && Array.isArray(ev.message?.content)) {
    const sub = !!ev.parent_tool_use_id;
    for (const block of ev.message.content) {
      if (block.type === "tool_result" && block.is_error) {
        const c = Array.isArray(block.content) ? block.content.map((x) => x.text ?? "").join(" ") : block.content;
        steps.push({ kind: "error", tool: "Error", text: oneLine(c ?? ""), sub });
      }
    }
    return { steps, result };
  }

  // Antigravity (`agy`) stream-json / json format
  const eventKind = ev.event ?? ev.type;
  if (eventKind === "result" || (provider === "agy" && "status" in ev && ("response" in ev || "conversation_id" in ev))) {
    const payload = ev.result && typeof ev.result === "object" ? ev.result : ev;
    const status = String(payload.status ?? "SUCCESS").toUpperCase();
    const usage = payload.usage ?? ev.usage ?? {};
    result = {
      ok: status === "SUCCESS" || status === "OK",
      text: typeof payload.response === "string" ? payload.response : typeof payload.text === "string" ? payload.text : "",
      sessionId: payload.conversation_id ?? payload.conversationId ?? payload.session_id ?? ev.conversation_id ?? ev.session_id,
      model: payload.model ?? ev.model,
      costUsd: Number(payload.total_cost_usd ?? payload.cost_usd ?? payload.costUsd) || 0,
      turns: Number(payload.num_turns ?? payload.turns) || 0,
      error: status !== "SUCCESS" && status !== "OK" ? payload.error || status.toLowerCase() : undefined,
      usage: {
        inputTokens: usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens ?? 0,
        outputTokens: usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens ?? 0,
        cacheReadTokens: usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? usage.cached_tokens ?? 0,
        cacheWriteTokens: usage.cache_creation_input_tokens ?? usage.cacheWriteTokens ?? 0,
      },
    };
    return { steps, result };
  }

  // Antigravity progress: {event:"step_update", step_update:{step_index, state, step_type, tool_info, text_delta}}.
  // A step repeats as it goes ACTIVE → DONE and text arrives in fragments, so `state` (one per run) remembers
  // which tool steps were shown and buffers each response's text until that step is DONE.
  const su = ev.step_update;
  if (eventKind === "step_update" && su && typeof su === "object") {
    const idx = su.step_index ?? -1;
    const done = su.state && su.state !== "ACTIVE";
    const sub = !!(ev.subagent || su.subagent);
    if (su.step_type === "tool" || su.tool_info || su.tool_name) {
      const info = su.tool_info ?? {};
      const name = info.name ?? su.tool_name ?? "tool";
      state.shown ??= new Set();
      if (!state.shown.has(idx)) {
        state.shown.add(idx);
        steps.push({ kind: "tool", tool: name, text: toolHintRaw(info.parameters ?? info.args ?? {}), sub });
      }
      const out = typeof info.output === "string" ? info.output : "";
      const failed = /exited with code [1-9]/i.test(out) || !!info.error || /^(ERROR|FAILED|CANCEL)/i.test(String(su.state ?? ""));
      if (done && failed) {
        const detail = info.error ?? out.replace(/^Command exited with code \d+\.\s*(Command output:)?\s*/i, "");
        steps.push({ kind: "error", tool: name, text: oneLine(String(detail) || String(su.state)), sub });
      }
    } else if (typeof su.text_delta === "string" || su.text) {
      state.text ??= {};
      state.text[idx] = (state.text[idx] ?? "") + (su.text_delta ?? su.text ?? "");
      if (done) {
        const text = state.text[idx];
        delete state.text[idx];
        if (text.trim()) steps.push({ kind: "text", text: oneLine(text), sub });
      }
    }
    return { steps, result };
  }

  // Antigravity incremental tool / text progress events (older shape)
  const toolCall = ev.toolCall ?? ev.tool_call ?? ev.step?.toolCall ?? ev.step?.tool_call;
  if (toolCall && typeof toolCall === "object") {
    const name = toolCall.name ?? ev.tool ?? "tool";
    const input = toolCall.args ?? toolCall.input ?? {};
    steps.push({ kind: "tool", tool: name, text: toolHintRaw(input), sub: !!ev.subagent });
    return { steps, result };
  }

  if (ev.error && eventKind !== "init") {
    steps.push({ kind: "error", tool: "Error", text: oneLine(ev.error), sub: !!ev.subagent });
    return { steps, result };
  }

  const textChunk = ev.text ?? ev.message?.text ?? ev.step?.text;
  if (typeof textChunk === "string" && textChunk.trim() && eventKind !== "text_delta") {
    steps.push({ kind: "text", text: oneLine(textChunk), sub: !!ev.subagent });
  }

  return { steps, result };
}

/**
 * @typedef {{
 *   ok: boolean;
 *   text: string;
 *   sessionId?: string;
 *   costUsd: number;
 *   turns: number;
 *   steps: number;
 *   timedOut: boolean;
 *   durationMs: number;
 *   error?: string;
 * }} AgentResult
 */

let quietAll = false;

/** `bun foundary run --quiet`: stop printing agent progress to the terminal (the dashboard still shows it). */
export function setQuiet(on) {
  quietAll = !!on;
}

export async function runAgent(cfg, agent, prompt, opts = {}) {
  const def = loadAgent(agent, cfg);
  const role = roleOf(agent);
  const { harness, providerConfig } = resolveHarness(cfg, opts.category ?? categoryFor(agent), agent);
  const { provider, category, args, stdin, model, env: harnessEnv } = buildCommand(cfg, agent, def, role, prompt, opts);

  const started = Date.now();
  const live = openRun({
    agent,
    role,
    provider,
    category,
    ticket: opts.ticket ?? process.env.FACTORY_TICKET,
    resumed: !!opts.resume,
    model,
  });

  // agy confines its agents' commands to their workspace, so their `bun foundary ask` goes through a
  // relay folder this process answers (see serveAsks in scribe.js). Not for the scribe itself.
  const cwd = opts.cwd ?? repoRoot();
  let stopAsks = null;
  let relayEnv = {};
  if (provider === "agy" && role !== "scribe") {
    const { ASK_DIR_ENV, askDirFor, serveAsks } = await import("./scribe");
    const dir = askDirFor(cwd);
    relayEnv = { [ASK_DIR_ENV]: dir };
    stopAsks = serveAsks(cfg, dir, opts.ticket ?? process.env.FACTORY_TICKET);
  }

  let proc;
  try {
    proc = Bun.spawn(args, {
      windowsHide: true,
      cwd,
      env: {
        ...process.env,
        ...harnessEnv,
        FACTORY_ROOT: repoRoot(),
        FACTORY_STATE: stateDir(),
        FACTORY_ROLE: role,
        FACTORY_AGENT: agent,
        FACTORY_PROVIDER: provider,
        FACTORY_CATEGORY: category,
        ...relayEnv,
        ...(opts.ticket ? { FACTORY_TICKET: opts.ticket } : {}),
        ...opts.env,
      },
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    stopAsks?.();
    live.end({ ok: false, error: e instanceof Error ? e.message : String(e) });
    throw e;
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, harness.timeoutMs);
  let stepsSeen = 0;
  const label = opts.ticket ? `${agent} ${opts.ticket}` : agent;
  const tail = [];
  const deltas = [];
  let parsedResult = null;
  let seenSessionId;
  const streamState = {};

  const [, stderr] = await Promise.all([
    readLines(proc.stdout, (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        tail.push(line);
        if (tail.length > 200) tail.shift();
        return;
      }
      if (ev.conversation_id || ev.conversationId || ev.session_id) {
        seenSessionId = ev.conversation_id ?? ev.conversationId ?? ev.session_id;
      }
      if (typeof ev.text_delta === "string") deltas.push(ev.text_delta);
      const { steps, result } = parseStreamEvent(provider, ev, streamState);
      if (result) parsedResult = result;
      for (const step of steps) {
        stepsSeen++;
        live.progress(step);
        if (!quietAll && opts.quiet !== true) logStep(label, step);
      }
    }),
    new Response(proc.stderr).text(),
  ]);

  const code = await proc.exited;
  clearTimeout(timer);
  stopAsks?.();
  const stdout = tail.join("\n");

  const usage = parsedResult?.usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const fallbackText = deltas.join("") || (provider === "custom" ? stdout : "");
  const ok = parsedResult ? code === 0 && parsedResult.ok : code === 0 && provider === "custom" && !!fallbackText;
  // the model that actually ran, when the harness says, else the one asked for: it sets the price
  const ranModel = parsedResult?.model ?? model;
  const { costUsd, costSource } = runCost(providerConfig, ranModel, usage, parsedResult?.costUsd);
  if (costSource === "unpriced")
    console.error(`[${label}] no price for ${provider} model ${ranModel ?? "(default)"}: add it to harness.providers.${provider}.pricing`);
  const result = {
    ok,
    provider,
    text: parsedResult?.text || fallbackText,
    sessionId: parsedResult?.sessionId ?? seenSessionId,
    costUsd,
    costSource,
    turns: parsedResult?.turns ?? 0,
    // progress steps streamed: proof the agent started even when it never reached its result
    // event (a harness killed by the timeout reports no turns)
    steps: stepsSeen,
    timedOut,
    durationMs: Date.now() - started,
    error: ok
      ? undefined
      : timedOut
        ? `timed out after ${Math.round(harness.timeoutMs / 60_000)} min (${stepsSeen} steps streamed, exit ${code})`
        : parsedResult?.error ?? ((stderr || stdout).slice(-2000) || `exit ${code}`),
  };

  live.end(result);
  event({
    type: "agent_run",
    agent,
    role,
    provider,
    category,
    model: ranModel,
    ticket: opts.ticket ?? process.env.FACTORY_TICKET,
    ok: result.ok,
    error: result.error,
    costUsd: result.costUsd,
    costSource,
    turns: result.turns,
    durationMs: result.durationMs,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    resumed: !!opts.resume,
  });
  return result;
}

/** Calls onLine for each non-empty line of a byte stream as it arrives. */
async function readLines(stream, onLine) {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of stream) {
    buf += decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(line);
      nl = buf.indexOf("\n");
    }
  }
  buf += decoder.decode();
  if (buf.trim()) onLine(buf.trim());
}

const oneLine = (s, max = 2000) => {
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** Short hint for a tool call across Claude Code and Antigravity tool arg names. */
function toolHintRaw(input = {}) {
  const v =
    input.description ??
    input.file_path ??
    input.Path ??
    input.TargetFile ??
    input.pattern ??
    input.command ??
    input.CommandLine ??
    input.prompt ??
    input.url;
  return v ? oneLine(v, 1000) : "";
}

function logStep(label, step) {
  const indent = step.sub ? "    " : "";
  if (step.kind === "text" && step.text) {
    console.error(`[${label}] ${indent}${step.text}`);
  } else if (step.kind === "tool") {
    const suffix = step.text ? `: ${step.text}` : "";
    console.error(`[${label}] ${indent}→ ${step.tool}${suffix}`);
  } else if (step.kind === "error" && step.text) {
    console.error(`[${label}] ${indent}✗ ${step.text}`);
  }
}

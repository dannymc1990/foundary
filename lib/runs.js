// Live agent logs: one small JSONL file per agent run in .foundary/runs.
// The process running the agent appends to it as the agent works; the dashboard (`bun foundary ui`,
// usually another process) tails the files. Logging here must never break an agent run.
import { appendFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { ensureDir, stateDir } from "./util";

const KEEP = 300;

export function runsDir() {
  return ensureDir(join(stateDir(), "runs"));
}

const oneLine = (s, max = 2000) => {
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function toolHint(input = {}) {
  const v =
    input.file_path ??
    input.Path ??
    input.TargetFile ??
    input.command ??
    input.CommandLine ??
    input.pattern ??
    input.description ??
    input.prompt ??
    input.url;
  return v ? oneLine(v, 1000) : "";
}

/**
 * Start a run log. Returns { id, progress(streamEvent), end(result) }.
 * Lines: {type:"start",…} then {type:"step",…}* then {type:"end",…}.
 */
export function openRun(meta) {
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${meta.agent}-${Math.random().toString(36).slice(2, 6)}`;
  let file = null;
  try {
    const dir = runsDir();
    const old = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort();
    for (const f of old.slice(0, Math.max(0, old.length - KEEP + 1))) rmSync(join(dir, f), { force: true });
    file = join(dir, `${id}.jsonl`);
  } catch {}
  let ended = false;
  const write = (o) => {
    if (!file) return;
    try {
      appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), ...o })}\n`);
    } catch {}
  };
  write({ type: "start", pid: process.pid, ...meta });

  return {
    id,
    /** Record one normalized progress step or legacy stream-json event: narration, tool calls, tool errors. */
    progress(ev) {
      if (ev && (ev.kind === "text" || ev.kind === "tool" || ev.kind === "error")) {
        write({ type: "step", kind: ev.kind, tool: ev.tool, text: oneLine(ev.text ?? ""), sub: !!ev.sub });
        return;
      }
      const content = ev?.message?.content;
      if (!Array.isArray(content)) return;
      const sub = !!ev.parent_tool_use_id;
      for (const block of content) {
        if (ev.type === "assistant" && block.type === "text" && block.text?.trim())
          write({ type: "step", kind: "text", text: oneLine(block.text), sub });
        else if (ev.type === "assistant" && block.type === "tool_use")
          write({ type: "step", kind: "tool", tool: block.name, text: toolHint(block.input), sub });
        else if (ev.type === "user" && block.type === "tool_result" && block.is_error) {
          const c = Array.isArray(block.content) ? block.content.map((x) => x.text ?? "").join(" ") : block.content;
          write({ type: "step", kind: "error", tool: "Error", text: oneLine(c ?? ""), sub });
        }
      }
    },
    end(result = {}) {
      if (ended) return;
      ended = true;
      write({
        type: "end",
        ok: !!result.ok,
        costUsd: result.costUsd ?? 0,
        costSource: result.costSource,
        turns: result.turns ?? 0,
        durationMs: result.durationMs ?? 0,
        error: result.error ? oneLine(result.error, 300) : undefined,
      });
    },
  };
}

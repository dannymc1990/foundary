// Shared protocol adapter for factory edit hooks so the same scripts work with
// both Claude Code (.claude/settings.json) and Antigravity (.agents/hooks.json).
import { isAbsolute, relative, resolve } from "node:path";

/**
 * Parse stdin JSON from either Claude Code or Antigravity hooks.
 * @returns {{
 *   protocol: "agy" | "claude";
 *   cwd?: string;
 *   error?: string;
 *   filePath?: string;
 *   added: string;
 *   removed: string;
 * }}
 */
export function parseHookInput(rawText) {
  const input = rawText?.trim() ? JSON.parse(rawText) : {};
  const isAgy = Boolean(input.toolCall || input.hookEventName);
  const args = (isAgy ? input.toolCall?.args : input.tool_input) ?? {};
  const filePath = args.file_path ?? args.Path ?? args.TargetFile ?? args.path ?? args.file;

  const added = [
    args.content,
    args.Content,
    args.CodeContent,
    args.new_string,
    args.Replacement,
    args.ReplacementContent,
    ...(args.edits ?? []).map((e) => e?.new_string),
    ...(args.Edits ?? []).map((e) => e?.Replacement),
    ...(args.ReplacementChunks ?? []).map((c) => c?.ReplacementContent),
  ]
    .filter((v) => typeof v === "string" && v.length > 0)
    .join("\n");

  const removed = [
    args.old_string,
    args.Target,
    args.TargetContent,
    ...(args.edits ?? []).map((e) => e?.old_string),
    ...(args.Edits ?? []).map((e) => e?.Target),
    ...(args.ReplacementChunks ?? []).map((c) => c?.TargetContent),
  ]
    .filter((v) => typeof v === "string" && v.length > 0)
    .join("\n");

  return {
    protocol: isAgy ? "agy" : "claude",
    cwd: input.cwd,
    error: input.error,
    filePath: typeof filePath === "string" ? filePath : undefined,
    added,
    removed,
  };
}

/** Resolve a hook file path to a POSIX-style path relative to `root` and an absolute path. */
export function resolveHookPath(root, filePath) {
  const absPath = isAbsolute(filePath) ? filePath : resolve(root, filePath);
  const rel = relative(root, absPath).replace(/\\/g, "/");
  return { absPath, rel };
}

export function preAllow(protocol) {
  if (protocol === "agy") console.log("{}");
  process.exit(0);
}

export function preDeny(protocol, reason) {
  if (protocol === "agy") {
    console.log(JSON.stringify({ decision: "deny", reason }));
    process.exit(0);
  }
  console.error(reason);
  process.exit(2);
}

export function postOk(protocol) {
  if (protocol === "agy") console.log("{}");
  process.exit(0);
}

export function postFail(protocol, message) {
  if (protocol === "agy") {
    console.log(JSON.stringify({ overwriteResult: message }));
    process.exit(0);
  }
  console.error(message);
  process.exit(2);
}

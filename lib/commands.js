// Which shell commands a factory agent may run, from the same rules Claude Code gets as --allowedTools
// (harness.bash[role], plus harness.allowWorker for workers). Antigravity's own allow-rules only match a
// command exactly when run headless, so its PreToolUse hook (node_modules/foundary/hooks/pre-command.js) applies these.

/** `Bash(git status:*)` → { prefix: "git status" }; `Bash(ls)` → { exact: "ls" }; other tools → null. */
export function parseRule(rule) {
  const m = String(rule).match(/^Bash\((.*)\)$/s);
  if (!m) return null;
  const body = m[1].trim();
  if (body === "*" || body === ":*") return { prefix: "" };
  return body.endsWith(":*") ? { prefix: body.slice(0, -2).trim() } : { exact: body };
}

/** The Bash rules a role (or agent) is allowed, as Claude Code would get them. */
export function rulesFor(cfg, role, agent) {
  const h = cfg.harness ?? {};
  const rules = [...(h.bash?.[role] ?? h.bash?.[agent] ?? [])];
  if (role === "worker") rules.push(...(h.allowWorker ?? []));
  return rules.map(parseRule).filter(Boolean);
}

/** Split a command line on && || ; | and newlines, outside quotes. */
export function splitCommand(line) {
  const parts = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === "\n" || c === ";" || c === "|" || (c === "&" && line[i + 1] === "&")) {
      if (line[i + 1] === c) i++; // && or ||
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

const matches = (seg, r) =>
  r.exact !== undefined ? seg === r.exact : r.prefix === "" || seg === r.prefix || seg.startsWith(`${r.prefix} `);

/**
 * Is this command line allowed? Every part of a compound command must match a rule.
 * @returns {{ ok: boolean; denied: string[] }}
 */
export function checkCommand(line, rules) {
  const denied = splitCommand(String(line ?? "")).filter((seg) => !rules.some((r) => matches(seg, r)));
  return { ok: denied.length === 0, denied };
}

/** The allowed commands, for the reason a denial gives the agent. */
export const describeRules = (rules) => rules.map((r) => (r.exact !== undefined ? r.exact : r.prefix ? `${r.prefix} …` : "anything")).join(", ");

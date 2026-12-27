#!/usr/bin/env bun
// Antigravity PreToolUse hook for run_command. Headless agy refuses every command that has no exact
// allow-rule, so factory agents on agy could not run tests or git. This allows the same commands the
// Claude Code harness allows that role (harness.bash / harness.allowWorker in the factory config) and
// denies the rest with the list, so the agent knows what it may run.
// Interactive sessions you drive yourself (no FACTORY_ROLE) get no decision: agy asks you as usual.
import { checkCommand, describeRules, rulesFor } from "../lib/commands";
import { loadConfig } from "../lib/config";

let input = {};
try {
  input = JSON.parse((await Bun.stdin.text()).trim() || "{}");
} catch {}
const role = process.env.FACTORY_ROLE;
const line = input.toolCall?.args?.CommandLine ?? input.toolCall?.args?.command;
const answer = (o) => {
  console.log(JSON.stringify(o));
  process.exit(0);
};
if (!role) answer({});
if (typeof line !== "string") answer({ decision: "deny", reason: "The factory command check could not read this command." });

// agy runs factory agents in "auto" mode, so a hook that fails would let any command through: deny instead
let rules;
try {
  rules = rulesFor(await loadConfig(), role, process.env.FACTORY_AGENT);
} catch (e) {
  answer({ decision: "deny", reason: `The factory command check failed (${e.message}); no command can run until it is fixed.` });
}
const { ok, denied } = checkCommand(line, rules);
if (ok) answer({ decision: "allow" });
answer({
  decision: "deny",
  reason: rules.length
    ? `Not allowed for a factory ${role}: ${denied.join(" ; ")}. Run one allowed command per call (no cd, no chaining into other programs). Allowed: ${describeRules(rules)}.`
    : `A factory ${role} may not run shell commands.`,
});

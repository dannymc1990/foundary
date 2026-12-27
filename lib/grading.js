// Grades what the sensors report against the "Check thoroughness" setting (checks.strictness).
// standard: everything the sensors report counts. lax: only findings whose severity is one of SEVERE
// may file a ticket or fail a merged ticket's verification; anything else (or anything ungraded) is
// dropped, so nitpicks never reach the queue or send merged work back.
// Plain code on purpose: the prompt asks for a severity, but this decides.

export const SEVERE = ["crash", "visual", "performance", "security"];
export const SEVERITIES = [...SEVERE, "minor"];

export const strictnessOf = (cfg) => (cfg?.checks?.strictness === "lax" ? "lax" : "standard");

const severityOf = (x) => String(x?.severity ?? "").trim().toLowerCase();

/** True when a finding with this severity counts at this strictness. */
export function counts(strictness, severity) {
  return strictness !== "lax" || SEVERE.includes(String(severity ?? "").trim().toLowerCase());
}

/** The prompt section that tells sensors how to grade. */
export function gradingPrompt(strictness) {
  const common = [
    "## Severity",
    `Give every ticket and every failed verification a \`severity\`: one of ${SEVERITIES.map((s) => `"${s}"`).join(", ")}.`,
    "- crash: an exception, freeze, failed build or failing test that stops the app or the work",
    "- visual: a major, obvious visual fault a user would notice at once (missing or broken rendering, garbled UI), not polish",
    "- performance: a real frame-time, memory or load-time problem, not a micro-optimisation",
    "- security: anything that could expose data, run untrusted code or be exploited",
    "- minor: everything else (polish, style, tidying, small edge cases, test quality, nice-to-haves)",
  ];
  if (strictness !== "lax") return common.join("\n");
  return [
    ...common,
    "",
    "**Thoroughness is set to LAX.** The project is early; only crash, visual, performance and security issues matter.",
    "- Do not file a ticket unless its severity is one of those four. A minor ticket is thrown away unread.",
    '- When verifying merged work, fail it (`"survived": false`) only for a crash, visual, performance or security problem.',
    "  If it does what it set out to do and broke nothing serious, it survived, even if it could be better.",
    "- Do not inflate a severity to get a ticket through: security first, then crashes, are what count most.",
  ].join("\n");
}

/**
 * Apply the strictness to one sensor's output. Returns the drafts to file and the verifications to
 * apply (an ungraded failure is passed with a note in lax mode), plus what was dropped for the log.
 */
export function gradeRound(out, strictness) {
  const drafts = [];
  const dropped = [];
  for (const d of out?.tickets ?? []) {
    if (counts(strictness, severityOf(d))) drafts.push(d);
    else dropped.push(d);
  }
  const verified = (out?.verified ?? []).map((v) => {
    if (v.survived || counts(strictness, severityOf(v))) return v;
    const sev = severityOf(v) || "ungraded";
    return { ...v, survived: true, note: `passed under lax checks (${sev} issue ignored): ${v.note ?? ""}`.trim(), waived: true };
  });
  return { drafts, verified, dropped };
}

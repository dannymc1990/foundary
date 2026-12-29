// How far discover has got: a checklist in the repo that the agent ticks as it works, so a run that was
// interrupted can be continued. Committed with the rest of discover's output. No checklist: never run.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { readText, repoRoot } from "./util";

export const CHECKLIST = ".agents/discovery-checklist.md";

/** The steps of .agents/agents/discover.md, in its order. */
const STEPS = [
  "Survey the repo",
  "Build the roadmap",
  "Decide the tiers",
  "Map the subsystems",
  "Fill the atlas",
  "Seed the shared context",
  "Set the standards",
  "Tune foundary.config.js",
  "Report",
];

const TEMPLATE = `# Discovery checklist

<!-- Kept by discover: a step is ticked once its result is on disk, and the next run continues from the
first open one. Without this file, discover counts as never run. -->

${STEPS.map((s) => `- [ ] ${s}`).join("\n")}
`;

const file = () => join(repoRoot(), CHECKLIST);

/** Counts the steps (lines at the margin); indented lines are the agent's own detail under a step. */
export function parseChecklist(text) {
  const steps = [...(text ?? "").matchAll(/^[-*] \[([ xX])\] (.+?)\s*$/gm)].map((m) => ({ done: m[1] !== " ", title: m[2] }));
  const done = steps.filter((s) => s.done).length;
  const state = !steps.length ? "none" : done === steps.length ? "done" : "partial";
  return { state, done, total: steps.length, next: steps.find((s) => !s.done)?.title ?? null, steps };
}

/** { state: "none" | "partial" | "done", done, total, next, steps } */
export const discoveryProgress = () => parseChecklist(existsSync(file()) ? readText(file()) : "");

/** Create the checklist if there is none (or start it over with `fresh`). Returns the progress. */
export function startChecklist({ fresh = false } = {}) {
  if (fresh || discoveryProgress().state === "none") {
    mkdirSync(dirname(file()), { recursive: true });
    writeFileSync(file(), TEMPLATE);
  }
  return discoveryProgress();
}

export function discoverPrompt(p) {
  const how = p.done
    ? `An earlier run was interrupted: ${CHECKLIST} has ${p.done} of ${p.total} steps ticked. Continue from "${p.next}"; don't redo ticked steps.`
    : `${CHECKLIST} has no step ticked yet. An earlier run may still have left partial work: check before you redo it.`;
  return `Discover this repository and fill the atlas, following your instructions. ${how} Tick each step in it as soon as it is finished. Work autonomously; do not ask questions — record open questions in your final report.`;
}

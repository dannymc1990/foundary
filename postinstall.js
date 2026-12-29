#!/usr/bin/env bun
// Runs when the package is installed (Bun: only once it is trusted, `bun add --trust`). Adds the agents,
// skills and hooks to the project; `bun foundary init` wires up the rest. Never fails the install.
import { git } from "./lib/git";
import { PACKAGE_DIR, scaffold, skipReason } from "./lib/scaffold";
import { STATE_DIR } from "./lib/util";

try {
  // INIT_CWD: where the install was started. Without it, the folder that holds node_modules.
  const project = process.env.INIT_CWD || PACKAGE_DIR.split(/[\\/]node_modules[\\/]/)[0];
  const skip = skipReason(project, git);
  if (skip) console.log(`foundary: nothing added to the project (${skip})`);
  else {
    const r = scaffold(project);
    console.log(`foundary: ${r.created.length} agent and skill files added. Next: bun foundary init`);
    if (r.updated.length) console.log(`foundary: ${r.updated.length} file(s) brought up to date, commit them: ${r.updated.join(", ")}`);
    if (r.ignored) console.log(`foundary: ${STATE_DIR}/ added to .gitignore`);
    if (r.differ.length) console.log(`foundary: kept your version of ${r.differ.length} file(s); \`bun foundary init --force\` replaces them`);
  }
} catch (e) {
  console.error(`foundary: could not add its files (${e.message}). Run \`bun foundary init\`.`);
}

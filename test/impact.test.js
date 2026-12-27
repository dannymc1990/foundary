// Which tests a change reaches (lib/impact.js). Run with: bun test ./test/impact.test.js
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaults } from "../lib/config";
import { git } from "../lib/git";
import { impactedTests } from "../lib/impact";

test("[spec] a changed file reaches the tests that import it, directly or through another file", () => {
  const root = mkdtempSync(join(tmpdir(), "foundary-impact-"));
  try {
    git(["init", "-q"], root);
    mkdirSync(join(root, "src/lib"), { recursive: true });
    writeFileSync(join(root, "src/lib/add.js"), "export const add = 1;\n");
    writeFileSync(join(root, "src/sum.js"), 'export { add } from "./lib/add";\n');
    writeFileSync(join(root, "src/sum.test.js"), 'import { add } from "./sum.js";\n');
    writeFileSync(join(root, "src/lonely.js"), "export const x = 1;\n");
    expect(impactedTests(defaults, root, ["src/lib/add.js"])).toEqual({ tests: ["src/sum.test.js"], uncovered: [] });
    expect(impactedTests(defaults, root, ["src/lonely.js"])).toEqual({ tests: [], uncovered: ["src/lonely.js"] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Where runtime state lives. Run with: bun test ./test/state.test.js
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("state goes to .factory at the repo root, or to FACTORY_STATE when set", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-state-")));
  const script = join(root, "state.js");
  writeFileSync(script, `import { stateDir } from ${JSON.stringify(join(import.meta.dir, "../lib/util.js"))};\nstateDir();\n`);
  const run = (FACTORY_STATE) => Bun.spawnSync(["bun", script], { cwd: root, env: { ...process.env, FACTORY_STATE } }).exitCode;
  try {
    expect(run("")).toBe(0);
    expect(existsSync(join(root, ".factory"))).toBe(true);
    expect(run(join(root, "elsewhere"))).toBe(0);
    expect(existsSync(join(root, "elsewhere"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

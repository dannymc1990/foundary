// The edit hook as an agent's harness starts it (hooks/post-edit.js). Run with: bun test ./test/hooks.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "foundary-hooks-"));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** Tell the hook that `text` was written to a.js; returns its exit code and output, and the file afterwards. */
function edited(text) {
  const file = join(dir, "a.js");
  writeFileSync(file, text);
  const env = { ...process.env, FACTORY_ROOT: dir, FACTORY_STATE: join(dir, "state") };
  const stdin = new TextEncoder().encode(JSON.stringify({ hook_event_name: "PostToolUse", cwd: dir, tool_input: { file_path: file } }));
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../hooks/post-edit.js")], { cwd: dir, env, stdin });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString(), text: readFileSync(file, "utf8") };
}

for (const name of ["foundary.config.js", "factory.config.js"])
  test(`[spec] an edited file is fixed, and what is left is reported to the agent (${name})`, () => {
    writeFileSync(join(dir, name), `export default { standards: { fileFix: "sed -i 's/UGLY/pretty/' {file}", fileCheck: "! grep WRONG {file}" } };\n`);
    expect(edited("// UGLY\n")).toMatchObject({ code: 0, text: "// pretty\n" });
    const bad = edited("// WRONG\n");
    expect(bad.code).toBe(2);
    expect(bad.out).toContain("Standards check failed for a.js");
  }, 30_000);

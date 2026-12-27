// Where runtime state lives. Run with: bun test ./test/state.test.js
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("state goes to .foundary at the repo root, or to FACTORY_STATE when set", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-state-")));
  const script = join(root, "state.js");
  writeFileSync(script, `import { stateDir } from ${JSON.stringify(join(import.meta.dir, "../lib/util.js"))};\nstateDir();\n`);
  const run = (FACTORY_STATE) => Bun.spawnSync(["bun", script], { cwd: root, env: { ...process.env, FACTORY_STATE } }).exitCode;
  try {
    expect(run("")).toBe(0);
    expect(existsSync(join(root, ".foundary"))).toBe(true);
    expect(run(join(root, "elsewhere"))).toBe(0);
    expect(existsSync(join(root, "elsewhere"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("[spec] a repo's old .factory state moves to .foundary, but not while something runs on it", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-state-")));
  const script = join(root, "state.js");
  writeFileSync(script, `import { stateDir } from ${JSON.stringify(join(import.meta.dir, "../lib/util.js"))};\nconsole.log(stateDir());\n`);
  const used = () => {
    const p = Bun.spawnSync(["bun", script], { cwd: root, env: { ...process.env, FACTORY_STATE: "", FACTORY_ROOT: root } });
    return p.stdout.toString().trim();
  };
  const old = join(root, ".factory");
  const now = join(root, ".foundary");
  try {
    mkdirSync(join(old, "tickets"), { recursive: true });
    writeFileSync(join(old, "tickets", "t-1.json"), "{}");
    writeFileSync(join(root, ".gitignore"), ".factory/\n");
    writeFileSync(join(old, "loop.pid"), String(process.pid));
    expect(used()).toBe(old);

    // an agent's note written under the new name meanwhile doesn't strand the queue
    mkdirSync(now);
    writeFileSync(join(now, "discovery.md"), "map");
    expect(used()).toBe(old);

    rmSync(join(old, "loop.pid"));
    expect(used()).toBe(now);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(now, "tickets", "t-1.json"))).toBe(true);
    expect(readFileSync(join(now, "discovery.md"), "utf8")).toBe("map");
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toContain(".foundary/");

    // a .factory folder that isn't the factory's is left alone
    mkdirSync(old);
    writeFileSync(join(old, "theirs.txt"), "x");
    rmSync(now, { recursive: true });
    expect(used()).toBe(now);
    expect(existsSync(join(old, "theirs.txt"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

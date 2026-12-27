// The gate's own fixer: generated files a worker rewrote are put back instead of failing the run.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { revertGenerated } from "../lib/gate";
import { git } from "../lib/git";

let dir;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

test("a worker's rebuilt dist/ is put back to main, committed or not, and its own files are kept", () => {
  dir = mkdtempSync(join(tmpdir(), "factory-revert-"));
  const g = (...a) => git(["-c", "user.name=t", "-c", "user.email=t@t", ...a], dir);
  g("init", "-q", "-b", "main");
  mkdirSync(join(dir, "dist"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "dist", "app.html"), "main build\n");
  writeFileSync(join(dir, "src", "a.js"), "a\n");
  g("add", "-A");
  g("commit", "-qm", "base");
  g("checkout", "-qb", "ticket");
  writeFileSync(join(dir, "dist", "app.html"), "worker build\n");
  writeFileSync(join(dir, "dist", "extra.js"), "chunk\n");
  g("add", "dist/extra.js");
  g("commit", "-qm", "worker committed a chunk");
  writeFileSync(join(dir, "src", "a.js"), "changed\n");

  expect(revertGenerated(dir, "main", ["dist/**"]).sort()).toEqual(["dist/app.html", "dist/extra.js"]);
  expect(readFileSync(join(dir, "dist", "app.html"), "utf8").trim()).toBe("main build");
  expect(existsSync(join(dir, "dist", "extra.js"))).toBe(false);
  expect(readFileSync(join(dir, "src", "a.js"), "utf8")).toBe("changed\n");
  expect(revertGenerated(dir, "main", ["dist/**"])).toEqual([]);
});

// The names of the config files (lib/config.js): foundary.*, with the old factory.* still working.
// Run with: bun test ./test/confignames.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { baseConfig, defaults } from "../lib/config";
import { matchesAny } from "../lib/util";

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "foundary-names-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const put = (f, text) => writeFileSync(join(dir, f), text);
/** Load the config of the repo in `dir` in a process of its own (it is cached per process); optionally save a setting. */
function load(save) {
  const script = `const { loadConfig, saveSettings } = await import(${JSON.stringify(join(import.meta.dir, "../lib/config.js"))});
const cfg = await loadConfig(); ${save ? `saveSettings(cfg, ${JSON.stringify(save)});` : ""}
console.log(JSON.stringify({ branch: cfg.mainBranch, workers: cfg.workers }));`;
  const p = Bun.spawnSync([process.execPath, "-e", script], { cwd: dir, env: { ...process.env, FACTORY_ROOT: dir, FACTORY_STATE: join(dir, "state") } });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return JSON.parse(p.stdout.toString().trim().split("\n").at(-1));
}

test("[spec] a repo with the old file names keeps its values, and settings go on being saved there", () => {
  put("factory.config.js", 'export default { mainBranch: "old" };\n');
  put("factory.settings.json", '{ "workers": 7 }\n');
  expect(load({ workers: 5 })).toEqual({ branch: "old", workers: 5 });
  expect(JSON.parse(readFileSync(join(dir, "factory.settings.json"), "utf8")).workers).toBe(5);
  expect(existsSync(join(dir, "foundary.settings.json"))).toBe(false);
});

test("[spec] the new names are read, and win over the old ones", () => {
  put("factory.config.js", 'export default { mainBranch: "old" };\n');
  put("foundary.config.js", 'export default { mainBranch: "new" };\n');
  put("foundary.settings.json", '{ "workers": 6 }\n');
  expect(load()).toEqual({ branch: "new", workers: 6 });
});

test("[spec] workers may change neither name, even with a protected list written before the rename", () => {
  const before = defaults.gate.protectedPaths.filter((p) => !p.startsWith("foundary."));
  for (const cfg of [defaults, baseConfig({ gate: { protectedPaths: before } })])
    for (const f of ["foundary.config.js", "foundary.settings.json", "factory.config.js", "factory.settings.json"])
      expect({ f, guarded: matchesAny(f, cfg.gate.protectedPaths) }).toEqual({ f, guarded: true });
  // a list that never guarded them is the repo's choice
  expect(baseConfig({ gate: { protectedPaths: ["docs/**"] } }).gate.protectedPaths).toEqual(["docs/**"]);
});

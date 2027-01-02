// The settings that are always written to foundary.settings.json (lib/config.js SAVED_SETTINGS).
// Run with: bun test ./test/savedsettings.test.js
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Runs `code` with lib/config.js loaded for a throwaway repo; returns what the settings file holds after it. */
function inRepo(settings, code, config = "export default {};") {
  const root = mkdtempSync(join(tmpdir(), "foundary-settings-"));
  dirs.push(root);
  const file = join(root, "foundary.settings.json");
  writeFileSync(join(root, "foundary.config.js"), config);
  if (settings !== null) writeFileSync(file, settings);
  const lib = JSON.stringify(join(import.meta.dir, "..", "lib", "config.js"));
  const r = Bun.spawnSync([process.execPath, "-e", `const c = await import(${lib}); const cfg = await c.loadConfig(); ${code}`], {
    cwd: root,
    env: { ...process.env, FACTORY_ROOT: root },
  });
  expect({ code: r.exitCode, err: r.exitCode ? r.stderr.toString() : "" }).toEqual({ code: 0, err: "" });
  return readFileSync(file, "utf8");
}
const DEFAULTS = { harness: { providers: { claude: { cacheTtl: "5m", userSetup: false } } }, monitor: { everyCompleted: 5 } };

test("[spec] missing saved settings are written on their defaults, even over the old monitor default in the config", () => {
  expect(JSON.parse(inRepo(null, "c.writeSavedSettings(cfg);"))).toEqual(DEFAULTS);
  expect(JSON.parse(inRepo(null, "c.writeSavedSettings(cfg);", "export default { monitor: { everyCompleted: 1 } };"))).toEqual(DEFAULTS);
});

test("[spec] values already in the settings file are kept, and a broken file is left alone", () => {
  const mine = { budget: { dailyUsd: 500 }, harness: { providers: { claude: { cacheTtl: "1h" } } }, monitor: { everyCompleted: 1 } };
  expect(JSON.parse(inRepo(JSON.stringify(mine), "c.writeSavedSettings(cfg);"))).toEqual({
    ...mine,
    harness: { providers: { claude: { cacheTtl: "1h", userSetup: false } } },
  });
  expect(inRepo("{ broken", "c.writeSavedSettings(cfg);")).toBe("{ broken");
});

test("the Settings page keeps them in the file on their default; other settings still drop out", () => {
  const out = inRepo('{"workers": 4, "monitor": {"everyCompleted": 9}}', 'c.saveSettings(cfg, { workers: 2, "monitor.everyCompleted": { reset: true }, "harness.providers.claude.cacheTtl": "5m" });');
  expect(JSON.parse(out)).toEqual({ monitor: { everyCompleted: 5 }, harness: { providers: { claude: { cacheTtl: "5m" } } } });
});

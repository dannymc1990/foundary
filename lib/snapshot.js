// A snapshot is a folder of evidence about the app as it is right now:
// configured command outputs, git activity, and optional screenshots + console errors.
// Sensors read snapshots; they never poke the live system themselves.
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { git, head } from "./git";
import { event } from "./metrics";
import { ensureDir, readJson, repoRoot, shAsync, shell, sleep, stateDir, writeJson } from "./util";

/**
 * @typedef {{
 *   id: string;
 *   dir: string;
 *   commit: string;
 *   t: string;
 *   steps: { name: string; file: string; exitCode: number; bytes: number }[];
 *   screens: string[];
 *   previous?: string;
 * }} Manifest
 */

const MAX_BYTES = 20_000;

export function snapshotsDir() {
  return ensureDir(join(stateDir(), "snapshots"));
}

export function latestSnapshot() {
  const ids = readdirSync(snapshotsDir()).sort();
  for (const id of ids.reverse()) {
    const m = readJson(join(snapshotsDir(), id, "manifest.json"), null);
    if (m) return m;
  }
  return null;
}

export async function takeSnapshot(cfg) {
  const root = repoRoot();
  const previous = latestSnapshot();
  const id = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = ensureDir(join(snapshotsDir(), id));
  const m = {
    id,
    dir,
    commit: head(),
    t: new Date().toISOString(),
    steps: [],
    screens: [],
    previous: previous?.dir,
  };

  const gitInfo = [
    "## Recent commits",
    git(["log", "--oneline", "-20"]).out,
    previous ? `## Changed since previous snapshot (${previous.commit.slice(0, 8)})` : "",
    previous ? git(["diff", "--stat", previous.commit, "HEAD"]).out : "",
  ].join("\n");
  writeFileSync(join(dir, "git.txt"), gitInfo);
  m.steps.push({ name: "git", file: "git.txt", exitCode: 0, bytes: gitInfo.length });

  for (const step of cfg.snapshot.steps) {
    const r = await shAsync(step.cmd, { cwd: root, timeoutMs: step.timeoutMs ?? 10 * 60_000 });
    const body = r.out.length > MAX_BYTES ? `…(trimmed)\n${r.out.slice(-MAX_BYTES)}` : r.out;
    const file = `${step.name}.txt`;
    writeFileSync(
      join(dir, file),
      `$ ${step.cmd}\n(exit ${r.code}${r.timedOut ? ", timed out" : ""})\n\n${body}\n`,
    );
    m.steps.push({ name: step.name, file, exitCode: r.code, bytes: body.length });
  }

  if (cfg.snapshot.screens) m.screens = await screenshots(cfg, dir);

  writeJson(join(dir, "manifest.json"), m);
  prune(cfg);
  event({
    type: "snapshot",
    id,
    commit: m.commit,
    failingSteps: m.steps.filter((s) => s.exitCode !== 0).map((s) => s.name),
  });
  return m;
}

/** Start the app, screenshot each path at desktop + mobile width, capture console errors. Needs `playwright`. */
async function screenshots(cfg, dir) {
  const sc = cfg.snapshot.screens;
  let pw;
  try {
    // optional dependency: resolved at runtime only
    const mod = "playwright";
    pw = await import(mod);
  } catch {
    writeFileSync(
      join(dir, "screens.txt"),
      "playwright is not installed: `bun add -d playwright && bunx playwright install chromium`",
    );
    return [];
  }
  const server = Bun.spawn([shell(), "-c", sc.startCmd], {
    windowsHide: true,
    cwd: repoRoot(),
    stdout: "ignore",
    stderr: "ignore",
  });
  const out = [];
  const consoleLines = [];
  try {
    const deadline = Date.now() + sc.readyTimeoutMs;
    for (;;) {
      try {
        const res = await fetch(sc.baseUrl);
        if (res.status < 500) break;
      } catch {}
      if (Date.now() > deadline) throw new Error(`app did not come up at ${sc.baseUrl}`);
      await sleep(1000);
    }
    const browser = await pw.chromium.launch();
    for (const [label, viewport] of [
      ["desktop", { width: 1440, height: 900 }],
      ["mobile", { width: 390, height: 844 }],
    ]) {
      const page = await browser.newPage({ viewport });
      page.on("console", (msg) => {
        if (["error", "warning"].includes(msg.type()))
          consoleLines.push(`[${label}] ${msg.type()}: ${msg.text()}`);
      });
      page.on("pageerror", (err) => consoleLines.push(`[${label}] pageerror: ${err.message}`));
      for (const p of sc.paths) {
        const name = `screen-${label}-${p.replace(/[^a-z0-9]+/gi, "_") || "root"}.png`;
        try {
          await page.goto(new URL(p, sc.baseUrl).toString(), { waitUntil: "networkidle", timeout: 30_000 });
          await page.screenshot({ path: join(dir, name), fullPage: true });
          out.push(name);
        } catch (e) {
          consoleLines.push(`[${label}] failed to load ${p}: ${e.message}`);
        }
      }
      await page.close();
    }
    await browser.close();
  } catch (e) {
    consoleLines.push(`screens: ${e.message}`);
  } finally {
    server.kill();
  }
  writeFileSync(join(dir, "console.txt"), consoleLines.join("\n") || "no console errors or warnings");
  return out;
}

function prune(cfg) {
  const ids = readdirSync(snapshotsDir()).sort();
  for (const id of ids.slice(0, Math.max(0, ids.length - cfg.snapshot.keep))) {
    const p = join(snapshotsDir(), id);
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  }
}

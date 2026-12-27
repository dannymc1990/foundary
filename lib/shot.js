// Screenshots of the built app for a ticket: `bun foundary shot --ticket <id> [--steps …]`.
// Uses Playwright when it is installed and can start a browser, else drives an installed Chrome or Edge
// over the DevTools protocol directly. Either way: serve the build, wait until the app is ready, run steps (keys,
// waits, JS) and save each `shot` to .foundary/shots/<ticket>/. The dashboard shows that folder
// as the ticket's screenshots.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { repoRoot, stateDir } from "./util";

const BROWSERS = [
  process.env.FACTORY_BROWSER,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe"),
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

export const shotsDir = (ticket) => join(stateDir(), "shots", ticket);

/** The ticket's screenshots, oldest first (file names start with a time stamp). */
export function listShots(ticket) {
  const dir = shotsDir(ticket);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.png$/i.test(f))
    .sort();
}

/**
 * A sensor filing a new ticket has no id yet: it shoots under `draft-<name>` and names that in the
 * draft's `shots`. Once the ticket exists its screenshots move to its id; a draft that was rejected
 * (duplicate, over the cap) has its folder removed.
 */
export function adoptShots(draft, id) {
  if (!/^draft-[\w.-]+$/.test(String(draft ?? ""))) return;
  const from = shotsDir(draft);
  if (!existsSync(from)) return;
  if (!id) return rmSync(from, { recursive: true, force: true });
  const to = shotsDir(id);
  mkdirSync(to, { recursive: true });
  for (const f of readdirSync(from)) renameSync(join(from, f), join(to, f));
  rmSync(from, { recursive: true, force: true });
}

/**
 * Steps, comma separated:
 *   wait:<ms> · click[:<x>:<y>] (default: centre) · hold:<Key> · release:<Key> · press:<Key>[:<ms>] · eval:<js> · shot[:<label>]
 * Keys are DOM `code` names: KeyW, ShiftLeft, Space, ArrowUp… A run with no `shot` step takes one at the end.
 */
export function parseSteps(text) {
  const steps = [];
  for (const raw of String(text ?? "").split(/,(?![^(]*\))/)) {
    const s = raw.trim();
    if (!s) continue;
    const i = s.indexOf(":");
    const op = (i < 0 ? s : s.slice(0, i)).toLowerCase();
    const arg = i < 0 ? "" : s.slice(i + 1);
    if (op === "wait") steps.push({ op, ms: Number(arg) || 0 });
    else if (op === "hold" || op === "release") steps.push({ op, key: arg });
    else if (op === "press") {
      const [key, ms] = arg.split(":");
      steps.push({ op, key, ms: Number(ms) || 80 });
    } else if (op === "eval") steps.push({ op, js: arg });
    else if (op === "click") {
      const [x, y] = arg.split(":").map((v) => (v === "" ? Number.NaN : Number(v)));
      steps.push({ op, x: Number.isFinite(x) ? x : null, y: Number.isFinite(y) ? y : null });
    } else if (op === "shot") steps.push({ op, label: arg });
    else throw new Error(`unknown step "${s}" (use wait, click, hold, release, press, eval, shot)`);
  }
  if (!steps.some((s) => s.op === "shot")) steps.push({ op: "shot", label: "" });
  return steps;
}

const KEYS = {
  Space: [" ", 32],
  ShiftLeft: ["Shift", 16],
  ShiftRight: ["Shift", 16],
  ControlLeft: ["Control", 17],
  AltLeft: ["Alt", 18],
  Enter: ["Enter", 13],
  Escape: ["Escape", 27],
  Tab: ["Tab", 9],
  ArrowUp: ["ArrowUp", 38],
  ArrowDown: ["ArrowDown", 40],
  ArrowLeft: ["ArrowLeft", 37],
  ArrowRight: ["ArrowRight", 39],
};
function keyInfo(code) {
  if (KEYS[code]) return { code, key: KEYS[code][0], vk: KEYS[code][1] };
  const m = /^Key([A-Z])$/.exec(code) ?? /^Digit([0-9])$/.exec(code);
  if (m) return { code, key: m[1].toLowerCase(), vk: m[1].charCodeAt(0) };
  throw new Error(`unknown key "${code}" (use DOM codes like KeyW, ShiftLeft, Space)`);
}

/** Minimal DevTools-protocol client over the page's WebSocket. */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = () => fail(new Error("could not connect to the browser"));
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    const p = msg.id && pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    msg.error ? p.fail(new Error(msg.error.message)) : p.ok(msg.result);
  };
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      pending.set(++id, { ok, fail });
      ws.send(JSON.stringify({ id, method, params }));
    });
  return { send, close: () => ws.close() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, what) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

// headless browsers never grant pointer lock, and apps that read input only while locked would sit on
// their pause screen: stand in for it, so a `click` step "locks" like a real one
const FAKE_POINTER_LOCK = `(() => {
  let locked = null;
  const fire = () => setTimeout(() => document.dispatchEvent(new Event("pointerlockchange")));
  Object.defineProperty(Document.prototype, "pointerLockElement", { get: () => locked, configurable: true });
  Element.prototype.requestPointerLock = function () { locked = this; fire(); return Promise.resolve(); };
  Document.prototype.exitPointerLock = function () { locked = null; fire(); };
  window.__factoryErrors = [];
  addEventListener("error", (e) => window.__factoryErrors.push(String(e.message)));
})();`;

const GL_ARGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--mute-audio", "--hide-scrollbars"];

/** Playwright (preferred): its own Chromium, or an installed Chrome/Edge if that is missing. */
async function playwrightDriver({ width, height, initScript }) {
  const { chromium } = await import("playwright");
  let browser;
  let lastError;
  for (const extra of [{}, { channel: "chrome" }, { channel: "msedge" }]) {
    try {
      browser = await chromium.launch({ headless: true, args: GL_ARGS, ...extra });
      break;
    } catch (e) {
      lastError = e;
    }
  }
  if (!browser) throw lastError;
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e.message ?? e)));
  if (initScript) await page.addInitScript(initScript);
  return {
    name: "playwright",
    goto: (url) => page.goto(url, { waitUntil: "load", timeout: 60_000 }),
    evaluate: (js) => page.evaluate(js),
    keyDown: (code) => page.keyboard.down(code),
    keyUp: (code) => page.keyboard.up(code),
    click: (x, y) => page.mouse.click(x, y),
    screenshot: () => page.screenshot({ type: "png" }),
    errors: async () => errors,
    close: () => browser.close(),
  };
}

/** Fallback: an installed Chrome or Edge driven over the DevTools protocol directly. */
async function cdpDriver({ width, height, initScript }) {
  const browser = BROWSERS.find((b) => existsSync(b));
  if (!browser) throw new Error("no Chrome or Edge found; set FACTORY_BROWSER to a Chromium executable");
  const port = 9300 + Math.floor(Math.random() * 600);
  const profile = join(tmpdir(), `factory-shot-${process.pid}-${Date.now()}`);
  const proc = Bun.spawn(
    [browser, "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${width},${height}`, "--no-first-run", "--no-default-browser-check", ...GL_ARGS, "about:blank"],
    { stdout: "ignore", stderr: "ignore", windowsHide: true },
  );
  const close = async () => {
    cdp?.close();
    proc.kill();
    await sleep(1000); // the browser holds its profile open for a moment after it exits
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {}
  };
  let cdp;
  try {
    const target = await waitFor(
      async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page"),
      15_000,
      "the browser to start",
    );
    cdp = await connect(target.webSocketDebuggerUrl);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    if (initScript) await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript });
  } catch (e) {
    await close();
    throw e;
  }
  const evaluate = async (js) => {
    const r = await cdp.send("Runtime.evaluate", { expression: js, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  };
  const key = async (type, code) => {
    const k = keyInfo(code);
    await cdp.send("Input.dispatchKeyEvent", {
      type,
      code: k.code,
      key: k.key,
      windowsVirtualKeyCode: k.vk,
      nativeVirtualKeyCode: k.vk,
      ...(type === "keyDown" && k.key.length === 1 ? { text: k.key } : {}),
    });
  };
  return {
    name: "devtools",
    goto: async (url) => {
      await cdp.send("Page.navigate", { url });
      await waitFor(() => evaluate("document.readyState === 'complete'"), 60_000, "the page to load");
    },
    evaluate,
    keyDown: (code) => key("keyDown", code),
    keyUp: (code) => key("keyUp", code),
    click: async (x, y) => {
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
        await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1 });
    },
    screenshot: async () => Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"),
    errors: async () => (await evaluate("window.__factoryErrors ?? []").catch(() => [])) ?? [],
    close,
  };
}

/**
 * Take screenshots for a ticket. Returns the saved file paths, the page's errors and which driver ran.
 * @param {any} cfg
 * @param {{ ticket: string; path?: string; steps?: string; width?: number; height?: number; html?: string; label?: string }} o
 */
export async function takeShots(cfg, o) {
  if (!o.ticket || !/^[\w.-]+$/.test(o.ticket)) throw new Error("--ticket <id> is required");
  const sc = cfg.shots ?? {};
  const html = resolve(repoRoot(), o.html ?? sc.html ?? "dist/index.html");
  if (!existsSync(html)) throw new Error(`no build at ${html}: run the snapshot (or \`bun run build\`) first`);
  // the prelude gets the app ready (say, closes a welcome dialog) before the caller's own steps
  const steps = parseSteps([sc.prelude, o.steps].filter(Boolean).join(","));
  const width = Number(o.width) || sc.width || 1280;
  const height = Number(o.height) || sc.height || 720;

  // serve the build folder over http: module workers and fetches don't run from file://
  const root = dirname(html);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const p = decodeURIComponent(new URL(req.url).pathname);
      const file = resolve(root, `.${p === "/" ? `/${basename(html)}` : p}`);
      if (!file.startsWith(root)) return new Response("no", { status: 403 });
      return existsSync(file) ? new Response(Bun.file(file)) : new Response("not found", { status: 404 });
    },
  });

  const opts = { width, height, initScript: sc.fakePointerLock === false ? null : FAKE_POINTER_LOCK };
  let driver;
  const failures = [];
  // FACTORY_SHOT_DRIVER=devtools (or playwright) forces one driver
  const only = process.env.FACTORY_SHOT_DRIVER;
  const makers = [playwrightDriver, cdpDriver].filter((m) => !only || m.name.toLowerCase().startsWith(only === "devtools" ? "cdp" : only));
  for (const make of makers) {
    try {
      driver = await make(opts);
      break;
    } catch (e) {
      failures.push(`${make.name.replace("Driver", "")}: ${String(e.message ?? e).split("\n")[0]}`);
    }
  }
  if (!driver) {
    server.stop(true);
    throw new Error(`no browser could start:\n${failures.join("\n")}`);
  }

  const saved = [];
  let errors = [];
  try {
    const page = o.path ?? sc.path ?? `/${basename(html)}`;
    await driver.goto(`http://127.0.0.1:${server.port}${page.startsWith("/") ? "" : "/"}${page}`);
    if (sc.ready) await waitFor(() => driver.evaluate(sc.ready), sc.readyTimeoutMs ?? 60_000, `the app to be ready (${sc.ready})`);
    await sleep(sc.settleMs ?? 1500);

    mkdirSync(shotsDir(o.ticket), { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
    let n = 0;
    for (const s of steps) {
      if (s.op === "wait") await sleep(s.ms);
      else if (s.op === "hold") await driver.keyDown(keyInfo(s.key).code);
      else if (s.op === "release") await driver.keyUp(keyInfo(s.key).code);
      else if (s.op === "press") {
        await driver.keyDown(keyInfo(s.key).code);
        await sleep(s.ms);
        await driver.keyUp(keyInfo(s.key).code);
      } else if (s.op === "click") await driver.click(s.x ?? width / 2, s.y ?? height / 2);
      else if (s.op === "eval") await driver.evaluate(s.js);
      else if (s.op === "shot") {
        const label = (s.label || o.label || "shot").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 40);
        const file = join(shotsDir(o.ticket), `${stamp}-${String(++n).padStart(2, "0")}-${label || "shot"}.png`);
        writeFileSync(file, await driver.screenshot());
        saved.push(file);
      }
    }
    errors = await driver.errors();
  } finally {
    await driver.close();
    server.stop(true);
  }
  return { saved, errors, driver: driver.name, skipped: failures };
}

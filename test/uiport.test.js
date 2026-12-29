// Which port the dashboard gets (lib/ui.js). Run with: bun test ./test/uiport.test.js
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { onFreePort } from "../lib/ui";

const CLI = join(import.meta.dir, "..", "cli.js");
const procs = [];
const dirs = [];
afterAll(async () => {
  for (const p of procs) p.kill();
  await Promise.all(procs.map((p) => p.exited));
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A port with nothing on it, away from the default so an open dashboard doesn't matter. */
const freePort = () =>
  new Promise((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

function project(port) {
  const dir = mkdtempSync(join(tmpdir(), "uiport-"));
  dirs.push(dir);
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "foundary.config.js"), `export default { ui: { port: ${port} } };\n`);
  return dir;
}

/** Run `foundary ui` and return the port in the address it prints, with the printed text. */
async function ui(dir, ...args) {
  const p = Bun.spawn([process.execPath, CLI, "ui", ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  procs.push(p);
  let text = "";
  const dec = new TextDecoder();
  for await (const chunk of p.stdout) {
    text += dec.decode(chunk);
    const at = /localhost:(\d+).*\n/.exec(text);
    if (at) return { port: Number(at[1]), text, p };
  }
  return { port: null, text: text + (await new Response(p.stderr).text()), p };
}
const state = async (port) => (await fetch(`http://localhost:${port}/api/state`)).json();

test("[spec] a second project's dashboard takes another port, and each serves its own project", async () => {
  const first = await freePort();
  const [a, b] = [project(first), project(first)];
  const ua = await ui(a);
  const ub = await ui(b);
  expect(ua.port).toBe(first);
  expect(ub.port).toBeGreaterThan(first);
  const [sa, sb] = [await state(ua.port), await state(ub.port)];
  expect(a.endsWith(sa.repo)).toBe(true);
  expect(b.endsWith(sb.repo)).toBe(true);
  expect(sb.host).toBe(`localhost:${ub.port}`);

  // starting it again in the same project points at the open one instead of opening another
  const again = await ui(b);
  expect(again.port).toBe(ub.port);
  expect(again.text).toContain("already open");
  expect(await again.p.exited).toBe(0);

  // a port asked for by name is not swapped for another
  const c = await ui(project(first), "--port", String(first));
  expect(c.port).toBe(null);
  expect(c.text).toContain(`port ${first} is in use`);
}, 60_000);

test("[spec] `run` finds or starts its own project's dashboard, not another's on the same port", async () => {
  const first = await freePort();
  const [a, b] = [project(first), project(first)];
  await ui(a);
  const script = `const { ensureUi } = await import(${JSON.stringify(join(import.meta.dir, "..", "lib", "ui.js"))}); console.log(JSON.stringify(await ensureUi({ ui: { port: ${first} } })));`;
  const ensure = () => JSON.parse(Bun.spawnSync([process.execPath, "-e", script], { cwd: b }).stdout.toString());
  try {
    const one = ensure();
    expect(one.started).toBe(true);
    expect(b.endsWith((await state(new URL(one.url).port)).repo)).toBe(true);
    expect(ensure()).toEqual({ ...one, started: false });
  } finally {
    Bun.spawnSync([process.execPath, CLI, "ui", "--stop"], { cwd: b });
  }
}, 60_000);

test("only a taken port moves on to the next; other failures are reported", () => {
  const boom = Object.assign(new Error("denied"), { code: "EACCES" });
  expect(() => onFreePort(5000, () => { throw boom; })).toThrow("denied");
  const taken = Object.assign(new Error("taken"), { code: "EADDRINUSE" });
  expect(() => onFreePort(65_534, () => { throw taken; })).toThrow("ports 65534 to 65535 are all in use");
});

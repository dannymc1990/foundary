// Discover's checklist (lib/discovery.js). Run with: bun test ./test/discovery.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CHECKLIST, discoverPrompt, discoveryProgress, startChecklist } from "../lib/discovery";

const rootBefore = process.env.FACTORY_ROOT;
let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "foundary-discovery-"));
  process.env.FACTORY_ROOT = dir;
});
afterEach(() => {
  if (rootBefore === undefined) delete process.env.FACTORY_ROOT;
  else process.env.FACTORY_ROOT = rootBefore;
  rmSync(dir, { recursive: true, force: true });
});
const path = () => join(dir, CHECKLIST);
const tick = (n) => {
  let left = n;
  writeFileSync(path(), readFileSync(path(), "utf8").replace(/^- \[ \]/gm, (m) => (left-- > 0 ? "- [x]" : m)));
};

test("[spec] without a checklist, discover counts as not done", () => {
  expect(discoveryProgress().state).toBe("none");
  expect(existsSync(path())).toBe(false); // asking doesn't create it
});

test("[spec] a later run keeps what is ticked and continues from the first open step", () => {
  startChecklist();
  tick(3);
  const p = startChecklist();
  expect(p).toMatchObject({ state: "partial", done: 3 });
  expect(p.next).toBe(p.steps[3].title);
  expect(discoverPrompt(p)).toContain(`Continue from "${p.next}"`);
});

test("[spec] it is done once every step is ticked; fresh starts over", () => {
  tick(startChecklist().total);
  expect(discoveryProgress().state).toBe("done");
  expect(startChecklist({ fresh: true })).toMatchObject({ state: "partial", done: 0 });
});

test("indented detail under a step does not count as a step", () => {
  const { total } = startChecklist();
  writeFileSync(path(), readFileSync(path(), "utf8").replace("- [ ] Fill the atlas", "- [ ] Fill the atlas\n  - [x] core/a.md\n  - [ ] core/b.md"));
  expect(discoveryProgress()).toMatchObject({ total, done: 0 });
});

// Ticket ids (lib/queue.js): a number names one ticket. Run with: bun test ./test/queueids.test.js
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create, get } from "../lib/queue";

const env = process.env.FACTORY_STATE;
let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-ids-"));
  process.env.FACTORY_STATE = dir;
});
afterEach(() => {
  env === undefined ? delete process.env.FACTORY_STATE : (process.env.FACTORY_STATE = env);
  rmSync(dir, { recursive: true, force: true });
});
const add = () => create({ title: "x", kind: "bug", acceptance: ["a"] }, "human").id;

test("[spec] asking for a ticket that is gone finds nothing, not another whose number starts the same", () => {
  for (let i = 0; i < 10; i++) add();
  rmSync(join(dir, "tickets", "t-1.json"));
  expect(get("t-1")).toBeNull();
  expect(get("t-10").id).toBe("t-10");
});

test("[spec] numbering carries on after the highest ticket when the counter file is lost", () => {
  for (let i = 0; i < 3; i++) add();
  rmSync(join(dir, "tickets", "t-1.json"));
  rmSync(join(dir, "ticket-seq.json"));
  expect(add()).toBe("t-4");
});

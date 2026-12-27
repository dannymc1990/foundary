// Ticket dependencies (lib/queue.js pendingDeps): what holds a ticket back. Run with: bun test ./test/deps.test.js
import { expect, test } from "bun:test";

import { pendingDeps } from "../lib/queue";

const T = (id, status, extra = {}) => ({ id, status, ...extra });
const waiting = (t, all) => pendingDeps(t, all).map((d) => d.id);

test("a ticket waits for dependencies that are not merged yet", () => {
  const all = [T("a", "review"), T("b", "open"), T("c", "open", { dependsOn: ["a", "b"] })];
  expect(waiting(all[2], all)).toEqual(["a", "b"]);
});

test("merged, dropped and missing dependencies hold nothing up", () => {
  const all = [T("a", "verify"), T("b", "done"), T("c", "dropped"), T("d", "open", { dependsOn: ["a", "b", "c", "gone"] })];
  expect(waiting(all[3], all)).toEqual([]);
});

test("a split feature counts as merged only once every ticket split from it is", () => {
  const all = [T("f", "split"), T("k1", "done", { parent: "f" }), T("k2", "review", { parent: "f" }), T("x", "open", { dependsOn: ["f"] })];
  expect(waiting(all[3], all)).toEqual(["f"]);
  all[2].status = "verify";
  expect(waiting(all[3], all)).toEqual([]);
});

test("a ticket without dependencies never waits", () => {
  expect(waiting(T("a", "open"), [T("a", "open")])).toEqual([]);
});

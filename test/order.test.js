// The dispatch ordering rule (lib/order.js). Run with: bun test ./test/deps.test.js
import { expect, test } from "bun:test";

import { dispatchOrder } from "../lib/order";

let n = 0;
const T = (id, priority, attempts = 0) => ({
  id,
  priority,
  attempts,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, n++)).toISOString(),
});
const ids = (out) => out.map((o) => `${o.t.id}${o.auto ? "*" : ""}`).join(" ");

test("with nothing placed by hand it is priority, then fewest attempts, then oldest", () => {
  const open = [T("low", 1), T("retried", 3, 1), T("old", 3), T("new", 3), T("mid", 2)];
  expect(ids(dispatchOrder(open, []))).toBe("old* new* retried* mid* low*");
});

test("placed tickets keep their order, whatever their priority", () => {
  const open = [T("a", 1), T("b", 3), T("c", 2)];
  expect(ids(dispatchOrder(open, ["a", "c", "b"]))).toBe("a c b");
});

test("an unplaced ticket goes before the first placed ticket with a lower priority", () => {
  const open = [T("p3", 3), T("p2", 2), T("p1", 1), T("fresh2", 2), T("fresh3", 3)];
  expect(ids(dispatchOrder(open, ["p3", "p2", "p1"]))).toBe("p3 fresh3* p2 fresh2* p1");
});

test("an unplaced ticket with no lower-priority placed ticket goes to the end", () => {
  const open = [T("p3", 3), T("p2", 2), T("fresh0", 0), T("fresh2", 2)];
  expect(ids(dispatchOrder(open, ["p3", "p2"]))).toBe("p3 p2 fresh2* fresh0*");
});

test("ids in the saved order that are no longer open, or listed twice, are ignored", () => {
  const open = [T("a", 2), T("b", 2)];
  expect(ids(dispatchOrder(open, ["gone", "b", "b", "a"]))).toBe("b a");
});

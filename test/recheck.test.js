// When a ticket is re-checked against main by its sensor before a worker is sent to it.
import { expect, test } from "bun:test";

import { recheckReason } from "../lib/loop";

const at = (h) => new Date(Date.parse("2026-12-18T12:00:00Z") - h * 3_600_000).toISOString();
const tk = (o) => ({ id: "t-2", title: "x", kind: "bug", area: [], acceptance: ["a"], createdAt: at(10), history: [], ...o });

test("a human retry after a worker found nothing left to do is re-checked once", () => {
  const history = [
    { t: at(5), status: "blocked", note: "no changes: the worker found nothing left to do. It reported: “already passes”" },
    { t: at(4), status: "open", note: "retry requested by human" },
  ];
  expect(recheckReason(tk({ history }), [])).toMatch(/nothing left/);
  expect(recheckReason(tk({ history, recheckedAt: at(3) }), [])).toBeNull();
  // a retry after any other block goes straight to a worker
  const other = [{ t: at(5), status: "blocked", note: "worker harness failed to start: x" }, history[1]];
  expect(recheckReason(tk({ history: other }), [])).toBeNull();
});

test("a follow-up is re-checked once its parent has merged since it was filed", () => {
  const parent = (status, mergedAt) => ({ id: "t-1", title: "parent", status, history: mergedAt ? [{ t: mergedAt, status: "verify", note: "merged" }] : [] });
  const f = tk({ source: "worker:t-1", createdAt: at(10) });
  expect(recheckReason(f, [parent("verify", at(2))])).toMatch(/follow-up of t-1/);
  expect(recheckReason({ ...f, recheckedAt: at(1) }, [parent("verify", at(2))])).toBeNull();
  expect(recheckReason(f, [parent("review", null)])).toBeNull();
  // filed after the parent merged: written against the merged code already
  expect(recheckReason(tk({ source: "worker:t-1", createdAt: at(1) }), [parent("done", at(2))])).toBeNull();
  expect(recheckReason(tk({ source: "human" }), [])).toBeNull();
});

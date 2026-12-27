// The ask relay (lib/scribe.js): agy agents cannot reach the scribe from their sandboxed shell, so
// `bun foundary ask` hands the question to the factory process through a folder in their workspace.
// Run with: bun test ./test/askrelay.test.js
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { askDirFor, askThroughRelay, serveAsks } from "../lib/scribe";

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "askrelay-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("the relay folder sits under the workspace's gitignored .foundary", () => {
  expect(askDirFor("/w/t-142").replaceAll("\\", "/")).toBe("/w/t-142/.foundary/ask");
});

test("a relayed question reaches the factory's scribe and its answer comes back", () =>
  withDir(async (dir) => {
    const seen = [];
    const stop = serveAsks({}, dir, "t-142", async (q, o) => {
      seen.push({ q, ...o });
      return `answer to ${q}`;
    });
    try {
      expect(await askThroughRelay(dir, "where is dom.js?", "worker")).toBe("answer to where is dom.js?");
    } finally {
      stop();
    }
    expect(seen).toEqual([{ q: "where is dom.js?", asker: "worker", ticket: "t-142" }]);
    expect(readdirSync(dir)).toEqual([]); // nothing left behind
  }));

test("a scribe failure is reported to the asking agent instead of hanging it", () =>
  withDir(async (dir) => {
    const stop = serveAsks({}, dir, "t-142", async () => {
      throw new Error("cannot take the scribe lock: EPERM");
    });
    try {
      await expect(askThroughRelay(dir, "q", "worker")).rejects.toThrow(/could not answer: cannot take the scribe lock/);
    } finally {
      stop();
    }
  }));

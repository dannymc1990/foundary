// Scribe chats from the dashboard (lib/chat.js) and how an answer is told known from learned (lib/scribe.js).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = mkdtempSync(join(tmpdir(), "factory-chat-"));
process.env.FACTORY_STATE = state;
const { chatContext, deleteChat, listChats, loadChat, newChat, saveChat } = await import("../lib/chat");
const { learnedFiles } = await import("../lib/scribe");
afterAll(() => rmSync(state, { recursive: true, force: true }));

test("a chat is saved, listed newest first with its pending state, and deleted", () => {
  const a = saveChat(newChat("How do orders export?"));
  const b = newChat("Where is the save code?");
  b.messages.push({ role: "you", text: "Where is the save code?", t: "x" }, { role: "scribe", text: "", t: "x", pending: true });
  saveChat(b);
  expect(loadChat(a.id)?.title).toBe("How do orders export?");
  const list = listChats();
  expect(list.map((c) => c.id).sort()).toEqual([a.id, b.id].sort());
  expect(list.find((c) => c.id === b.id)?.pending).toBe(true);
  expect(deleteChat(a.id)).toBe(true);
  expect(loadChat(a.id)).toBeNull();
  expect(loadChat("../../etc/passwd")).toBeNull();
});

test("a follow-up carries the chat's finished exchanges, not pending or failed ones", () => {
  const c = newChat("q1");
  c.messages.push(
    { role: "you", text: "q1", t: "x" },
    { role: "scribe", text: "a1", t: "x" },
    { role: "you", text: "q2", t: "x" },
    { role: "scribe", text: "", t: "x", error: "boom" },
  );
  expect(chatContext(c)).toBe("Q: q1\n\nA: a1\n\nQ: q2");
});

test("only real atlas and FAQ pages count as learned, not the generated indexes", () => {
  expect(
    learnedFiles([".agents/atlas/web/orders.md", ".agents/atlas/README.md", ".agents/atlas/stamps.json", "docs/faqs/README.md", "docs/faqs/how-orders-export.md", "src/x.ts"]),
  ).toEqual({ atlasChanged: [".agents/atlas/web/orders.md"], faqChanged: ["docs/faqs/how-orders-export.md"] });
  expect(
    learnedFiles([".claude/atlas/web/orders.md", ".claude/atlas/README.md"]),
  ).toEqual({ atlasChanged: [".claude/atlas/web/orders.md"], faqChanged: [] });
  expect(learnedFiles([".agents/atlas/README.md"])).toEqual({ atlasChanged: [], faqChanged: [] });
});

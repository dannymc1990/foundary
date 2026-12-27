// Conversations with the scribe from the dashboard. One JSON file per chat under
// .foundary/chats/, so they survive a restart and git never sees them.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, readJson, stateDir, writeJson } from "./util";

/**
 * @typedef {{ role: "you" | "scribe"; text: string; t: string; pending?: boolean; error?: string; meta?: object }} Message
 * @typedef {{ id: string; title: string; createdAt: string; updatedAt: string; messages: Message[] }} Chat
 */

export const chatsDir = () => join(stateDir(), "chats");
export const isChatId = (id) => /^c-[a-z0-9]+$/.test(id ?? "");
const file = (id) => join(chatsDir(), `${id}.json`);

/** @returns {Chat | null} */
export function loadChat(id) {
  return isChatId(id) && existsSync(file(id)) ? readJson(file(id), null) : null;
}

/** @param {Chat} c */
export function saveChat(c) {
  ensureDir(chatsDir());
  c.updatedAt = new Date().toISOString();
  writeJson(file(c.id), c);
  return c;
}

/** @returns {Chat} */
export function newChat(question) {
  const first = question.split("\n")[0].trim();
  const t = new Date().toISOString();
  return {
    id: `c-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    title: first.length > 80 ? `${first.slice(0, 79)}…` : first,
    createdAt: t,
    updatedAt: t,
    messages: [],
  };
}

export function deleteChat(id) {
  if (!isChatId(id) || !existsSync(file(id))) return false;
  rmSync(file(id), { force: true });
  return true;
}

/** Every chat, newest activity first, without its messages. */
export function listChats() {
  let names = [];
  try {
    names = readdirSync(chatsDir()).filter((f) => f.endsWith(".json"));
  } catch {}
  return names
    .map((f) => readJson(join(chatsDir(), f), null))
    .filter((c) => c?.id)
    .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, pending: !!c.messages.at(-1)?.pending, n: c.messages.length }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** The earlier exchanges of a chat, short, for a follow-up question. */
export function chatContext(c, pairs = 3) {
  const done = c.messages.filter((m) => !m.pending && !m.error);
  return done
    .slice(-pairs * 2)
    .map((m) => `${m.role === "you" ? "Q" : "A"}: ${m.text.length > 1500 ? `${m.text.slice(0, 1500)}…` : m.text}`)
    .join("\n\n");
}

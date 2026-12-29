// Append-only event log (.foundary/events.jsonl). The monitor reads everything from here.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./util";

/**
 * @typedef {{ t: string; type: string; [k: string]: unknown }} Event
 */

export function event(e) {
  const line = JSON.stringify({ t: new Date().toISOString(), ticket: process.env.FACTORY_TICKET, ...e });
  try {
    appendFileSync(join(stateDir(), "events.jsonl"), `${line}\n`);
  } catch (err) {
    // An agent's sandbox may not write outside its worktree. Its gate must still give a verdict, so only
    // the log line is lost. Anywhere else a lost event is a fault (spend is counted from this file).
    if (!process.env.FACTORY_ROLE || !["EPERM", "EACCES", "EROFS"].includes(err.code)) throw err;
    console.error(`foundary: could not log this ${e.type} (${err.code}); carrying on`);
  }
}

export function readEvents(sinceDays) {
  const p = join(stateDir(), "events.jsonl");
  if (!existsSync(p)) return [];
  const since = sinceDays ? Date.now() - sinceDays * 86_400_000 : 0;
  const out = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (Date.parse(e.t) >= since) out.push(e);
    } catch {}
  }
  return out;
}

/** Dollars spent on agent runs today (UTC). */
export function spentToday() {
  const day = new Date().toISOString().slice(0, 10);
  return readEvents(1)
    .filter((e) => e.type === "agent_run" && e.t.startsWith(day))
    .reduce((s, e) => s + (Number(e.costUsd) || 0), 0);
}

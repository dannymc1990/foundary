// Roadmap import: turns a markdown roadmap into feature tickets, a few at a time, in order.
//
// Layouts understood (detected automatically, or force one with --level):
//   headings   "## Feature" (the deepest heading level that has several entries is the item level;
//              higher headings such as "## Q1" become context in each item's note)
//   bullets    "- Feature" at the top level, indented lines underneath are its body
//
// Inside an item's body these lines are read as fields; everything else becomes the note:
//   Accept: …  /  Acceptance:  (inline, or the bullets right under it)   → acceptance criteria
//   Area: a, b                                                            → area
//   Priority: 0-3     Kind: feature|bug|ux|…     Status: done|skip         → as named
// Items that are checked ("- [x]"), marked ✅, "(done)", or "Status: done" are skipped.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { event } from "./metrics";
import { create, get, loadAll } from "./queue";
import { readJson, repoRoot, stateDir, writeJson } from "./util";

/**
 * @typedef {{
 *   key: string;
 *   title: string;
 *   section: string[];
 *   notes: string;
 *   acceptance: string[];
 *   area: string[];
 *   priority?: number;
 *   kind?: Kind;
 *   done: boolean;
 *   line: number;
 * }} RoadmapItem
 */

/**
 * @typedef {Record<string, { ticket: string; title: string; importedAt: string; file: string }>} Imported
 */

const DONE_RE = /^\s*(?:[-*+]\s*)?\[[xX]\]|✅|✔|\((?:done|shipped)\)|~~.+~~\s*$/i;

export function slug(title) {
  return title
    .toLowerCase()
    .replace(/\[[ xX]\]|✅|✔|\((?:done|shipped)\)|~~/gi, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function cleanTitle(raw) {
  return raw
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/^\[[ xX]\]\s*/, "")
    .replace(/✅|✔|\((?:done|shipped)\)/gi, "")
    .replace(/~~/g, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .trim();
}

/** Parse body lines into fields + free-text notes. */
function parseBody(lines) {
  const acceptance = [];
  let area = [];
  let priority;
  let kind;
  let done = false;
  const notes = [];
  let inAccept = false;
  let acceptIndent = -1;

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    const field = line.match(
      /^\s*(?:[-*+]\s*)?\**(accept(?:ance)?(?: criteria)?|area|priority|kind|status)\**\s*:\s*(.*)$/i,
    );
    if (field) {
      inAccept = false;
      const [, name, value] = field;
      const key = name.toLowerCase();
      if (key.startsWith("accept")) {
        if (value.trim()) acceptance.push(...value.split(/\s*;\s*/).filter(Boolean));
        inAccept = true;
        acceptIndent = line.search(/\S/);
      } else if (key === "area")
        area = value
          .split(/[,\s]+/)
          .map((s) => s.replace(/`/g, ""))
          .filter(Boolean);
      else if (key === "priority") priority = Number(value.match(/\d/)?.[0] ?? 3);
      else if (key === "kind") kind = value.trim().toLowerCase();
      else if (key === "status") done = /done|shipped|complete|skip/i.test(value);
      continue;
    }
    if (inAccept) {
      const bullet = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.*)$/);
      if (bullet && bullet[1].length >= acceptIndent) {
        acceptance.push(bullet[2].trim());
        continue;
      }
      if (!line.trim()) continue;
      inAccept = false;
    }
    notes.push(line);
  }
  return {
    acceptance,
    area,
    priority,
    kind,
    done,
    notes: notes
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  };
}

const MILESTONE_RE =
  /^(q[1-4]\b|h[12]\b|phase|milestone|sprint|release|v?\d+(\.\d+)*\b|\d{4}|now\b|next\b|later\b|soon\b|backlog|planned|in progress|done\b|shipped|completed|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b)/i;
const DONE_SECTION_RE = /^(done|shipped|completed|released)\b/i;
const TOP_BULLET_RE = /^(?:[-*+]|\d+[.)])\s+(.*)$/;

export function parseRoadmap(src, opts = {}) {
  const text = src.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  const lines = text.split(/\r?\n/);

  // ignore fenced code blocks when looking for structure
  const inFence = [];
  let fence = false;
  for (const l of lines) {
    const marker = /^\s*```/.test(l);
    if (marker) fence = !fence;
    inFence.push(fence || marker);
  }
  const headings = lines
    .map((l, i) => ({ i, m: inFence[i] ? null : l.match(/^(#{1,6})\s+(.*)$/) }))
    .filter((h) => h.m)
    .map((h) => ({
      i: h.i,
      level: h.m[1].length,
      text: h.m[2].trim(),
    }));
  // a single "# Title" is the document title, not context
  const dropTitle = headings.filter((h) => h.level === 1).length === 1;
  const context = (section) => (dropTitle ? section.slice(1) : section).filter(Boolean);
  const sectionDone = (section) => section.some((s) => s && DONE_SECTION_RE.test(s));

  // item level: forced, else the deepest heading level with at least two entries
  let level = opts.bullets ? 0 : opts.level;
  if (level === undefined) {
    const counts = new Map();
    for (const h of headings) counts.set(h.level, (counts.get(h.level) ?? 0) + 1);
    const candidates = [...counts.entries()].filter(([, n]) => n >= 2).map(([l]) => l);
    level = candidates.length ? Math.max(...candidates) : 0;
    // ...unless those headings are milestones ("Q1", "Now/Next/Later", "v2") holding bullet lists
    if (level > 0) {
      const atLevel = headings.filter((h) => h.level === level);
      const milestoneLike = atLevel.filter((h) => MILESTONE_RE.test(cleanTitle(h.text))).length;
      const withBullets = atLevel.filter((h) => {
        const end = headings.find((n) => n.i > h.i && n.level <= level)?.i ?? lines.length;
        return lines.slice(h.i + 1, end).filter((l) => TOP_BULLET_RE.test(l)).length >= 1;
      }).length;
      if (milestoneLike * 2 >= atLevel.length && withBullets * 2 >= atLevel.length) level = 0;
    }
  }

  const items = [];
  const section = [];
  const setSection = (lvl, text) => {
    section.length = lvl - 1;
    section[lvl - 1] = cleanTitle(text);
  };

  if (level > 0) {
    for (let k = 0; k < headings.length; k++) {
      const h = headings[k];
      if (h.level < level) {
        setSection(h.level, h.text);
        continue;
      }
      if (h.level > level) continue; // sub-headings belong to the item body
      const end = headings.slice(k + 1).find((n) => n.level <= level)?.i ?? lines.length;
      const body = parseBody(lines.slice(h.i + 1, end));
      const title = cleanTitle(h.text);
      items.push({
        key: slug(title),
        title,
        section: context(section),
        ...body,
        done: body.done || DONE_RE.test(h.text) || sectionDone(section),
        line: h.i + 1,
      });
    }
    return items;
  }

  // bullets layout: top-level list items; indented lines are the body
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i]) continue;
    const l = lines[i];
    const h = l.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      setSection(h[1].length, h[2]);
      continue;
    }
    const top = l.match(TOP_BULLET_RE);
    if (!top) continue;
    const body = [];
    let j = i + 1;
    while (
      j < lines.length &&
      (/^\s+\S/.test(lines[j]) || (!lines[j].trim() && /^\s+\S/.test(lines[j + 1] ?? "")))
    ) {
      body.push(lines[j].replace(/^ {2,4}|^\t/, ""));
      j++;
    }
    // "Title — note" puts the note inline
    const [head, inline] = top[1].split(/\s+[—–]\s+/, 2);
    const title = cleanTitle(head);
    const parsed = parseBody(inline ? [inline, ...body] : body);
    items.push({
      key: slug(title),
      title,
      section: context(section),
      ...parsed,
      done: parsed.done || DONE_RE.test(l) || sectionDone(section),
      line: i + 1,
    });
    i = j - 1;
  }
  return items;
}

// ---------------------------------------------------------------- import

function importedPath() {
  return join(stateDir(), "roadmap.json");
}

export function loadImported() {
  return readJson(importedPath(), {});
}

/** A roadmap feature is still active until it, and every ticket split from it, is finished. */
function isActive(ticketId, all) {
  const t = all.find((x) => x.id === ticketId);
  if (!t) return false;
  if (["done", "dropped", "failed"].includes(t.status)) return false;
  if (t.status === "split") {
    const kids = all.filter((x) => x.parent === t.id);
    return kids.some((k) => !["done", "dropped", "failed"].includes(k.status));
  }
  return true;
}

export function roadmapStatus(file, opts = {}) {
  const items = parseRoadmap(readFileSync(file, "utf8"), opts);
  const imported = loadImported();
  const all = loadAll();
  return items.map((it) => {
    const rec = imported[it.key];
    let state;
    if (it.done && !rec) state = "skipped";
    else if (!rec) state = "queued";
    else state = isActive(rec.ticket, all) ? "active" : "finished";
    return { item: it, ticket: rec?.ticket, state, ticketStatus: rec ? get(rec.ticket)?.status : undefined };
  });
}

export function resolveRoadmapFile(cfg, file) {
  const f = file ?? cfg.roadmap.file;
  if (!f)
    throw new Error(
      "no roadmap file: pass one (`bun foundary import roadmap.md`) or set roadmap.file in foundary.config.js",
    );
  const p = resolve(repoRoot(), f);
  if (!existsSync(p)) throw new Error(`roadmap not found: ${p}`);
  return p;
}

/**
 * Import roadmap items as feature tickets, in file order, skipping done and already-imported ones.
 *   next: import exactly this many new items
 *   keep: top up so at most this many roadmap features are active at once
 */
export function importRoadmap(cfg, file, opts = {}) {
  const status = roadmapStatus(file, { level: opts.level, bullets: opts.bullets });
  const active = status.filter((s) => s.state === "active").length;
  const queued = status.filter((s) => s.state === "queued");
  const want = opts.next !== undefined ? opts.next : Math.max(0, (opts.keep ?? cfg.roadmap.keep) - active);
  const picks = queued.slice(0, want);
  const imported = loadImported();
  const added = [];

  for (const { item } of picks) {
    if (opts.dryRun) {
      added.push({ item });
      continue;
    }
    const context = item.section.length ? `Roadmap: ${item.section.join(" › ")}\n\n` : "";
    const t = create(
      {
        title: item.title,
        kind: item.kind ?? "feature",
        priority: item.priority ?? 3,
        area: item.area,
        acceptance: item.acceptance,
        notes: `${context}${item.notes}`.trim() || undefined,
      },
      "roadmap",
    );
    imported[item.key] = {
      ticket: t.id,
      title: item.title,
      importedAt: new Date().toISOString(),
      file,
    };
    added.push({ item, ticket: t });
    event({ type: "roadmap_import", ticket: t.id, title: item.title });
  }
  if (!opts.dryRun) writeJson(importedPath(), imported);
  return {
    added,
    active: active + (opts.dryRun ? 0 : added.length),
    remaining: queued.length - picks.length,
  };
}

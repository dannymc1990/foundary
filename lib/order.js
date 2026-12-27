// The dispatch order of open tickets. A human can place tickets by hand (.foundary/order.json);
// every ticket not placed yet is slotted in by priority. The loop takes the first eligible ticket
// in this order, so with nothing placed by hand it is plain priority order, as before.
import { join } from "node:path";

import { readJson, stateDir, writeJson } from "./util";

const orderPath = () => join(stateDir(), "order.json");

/** Ticket ids placed by hand, first to dispatch first. */
export function loadOrder() {
  const o = readJson(orderPath(), null);
  return Array.isArray(o?.order) ? o.order.filter((id) => typeof id === "string") : [];
}

export function saveOrder(ids) {
  writeJson(orderPath(), { order: [...new Set(ids)] });
}

/** Tickets nobody has placed: highest priority first, then fewest attempts, then oldest. */
export function byPriority(a, b) {
  return (
    b.priority - a.priority || a.attempts - b.attempts || Date.parse(a.createdAt) - Date.parse(b.createdAt)
  );
}

/**
 * The ordering rule. Placed tickets keep the order they were given. Each unplaced ticket goes
 * directly before the first placed ticket with a lower priority, or to the end when there is none;
 * unplaced tickets that land in the same slot are sorted by `byPriority`.
 * Returns [{ t, auto }] where `auto` marks a ticket that was slotted in, not placed by hand.
 */
export function dispatchOrder(open, order = loadOrder()) {
  const byId = new Map(open.map((t) => [t.id, t]));
  const seen = new Set();
  const placed = [];
  for (const id of order) {
    const t = byId.get(id);
    if (t && !seen.has(id)) {
      seen.add(id);
      placed.push(t);
    }
  }
  const unplaced = open.filter((t) => !seen.has(t.id)).sort(byPriority);
  const slots = new Map(); // placed ticket id → unplaced tickets that go directly before it
  const tail = [];
  for (const u of unplaced) {
    const anchor = placed.find((p) => p.priority < u.priority);
    if (!anchor) tail.push(u);
    else if (slots.has(anchor.id)) slots.get(anchor.id).push(u);
    else slots.set(anchor.id, [u]);
  }
  const out = [];
  for (const p of placed) {
    for (const u of slots.get(p.id) ?? []) out.push({ t: u, auto: true });
    out.push({ t: p, auto: false });
  }
  for (const u of tail) out.push({ t: u, auto: true });
  return out;
}

/**
 * Place a ticket by hand: before another ticket, at a 1-based position, or at the top.
 * Placing one ticket fixes the whole order as it stands, so nothing else shifts.
 * Returns false when the ticket is not open.
 */
export function placeTicket(open, id, where = {}) {
  if (!open.some((t) => t.id === id)) return false;
  const ids = dispatchOrder(open)
    .map((o) => o.t.id)
    .filter((x) => x !== id);
  let at = 0;
  if (where.before) {
    at = ids.indexOf(where.before);
    if (at < 0) at = ids.length;
  } else if (where.position !== undefined) {
    at = Math.max(0, Math.min(ids.length, Math.round(Number(where.position)) - 1 || 0));
  } else if (where.end) {
    at = ids.length;
  }
  ids.splice(at, 0, id);
  saveOrder(ids);
  return true;
}

/** Forget where a ticket was placed, so it is slotted by priority again (after a priority change). */
export function unplaceTicket(id) {
  const order = loadOrder();
  if (order.includes(id)) saveOrder(order.filter((x) => x !== id));
}

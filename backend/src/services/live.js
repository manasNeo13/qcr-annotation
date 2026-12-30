/**
 * Live captures: one shared poller per backend process; browsers ask /api/live/events every 30s.
 *
 *   DB  ──(every 30s, session_results by _id)──▶ poller ──▶ buffer (15 min) ──▶ /api/live/events?since=
 *
 * - Polls only while someone is watching (a browser asked in the last ~40s).
 * - Browser away longer than the buffer / poller restarted since → `stale: true` → browser reloads lists.
 * - Re-reads the last 2 min each tick (inserts can land slightly out of _id order) + `seen` set → no dupes.
 * - DB errors → back off (30s, 60s, 2 min, max 4 min). Never crashes the API.
 * - Events are filtered per user by store scope (repo.live.visibleTo).
 * - Edits (any app) on captures from the last 24h: value fingerprints compared tick to tick → "updated" { envs }.
 *   (Older captures: edits not seen.)
 * - Deletions are NOT watched (rare; 2026-12-05) → deleted captures leave lists on the next reload / new capture.
 */
import { env } from '../config/env.js';
import { repo } from '../repos/index.js';

// Split team: assign new captures BEFORE announcing → members' lists + events already filtered.
const split = env.DATA_SOURCE === 'mongo' ? await import('../repos/split.js') : null;

export const POLL_MS = 30_000;
const OVERLAP_MS = 120_000;
const SEEN_MS = OVERLAP_MS + 10 * 60_000;
const BUFFER_MS = 15 * 60_000;
const ACTIVE_MS = 2 * POLL_MS + 10_000;
const MAX_BACKOFF = 8;
const EDIT_WINDOW_MS = 24 * 3600_000;
const EDIT_LIMIT = 5000; // newest docs fingerprinted per tick

const seen = new Map(); // session_results _id → first seen (ms)
/** Announced events: { id, env, ts, ean, batch, stores, at } (at = server ms when announced). */
let buffer = [];
const listeners = new Set();

let timer = null;
let primed = false;
let bookmark = 0; // newest insert time seen (ms)
let failures = 0;
let lastPoll = 0;
let runStart = 0; // server ms the current poller run started (events before it unknown)
let prints = null; // session_results _id → { env, hash } at last tick
/** Edited captures: { env, key, stores, at }. */
let updBuffer = [];

/** Called with new events (e.g. clear cached id lists). */
export const onNewCaptures = (fn) => listeners.add(fn);

const isActive = () => Date.now() - lastPoll < ACTIVE_MS;
// key = row id in lists (lib/rowKey.js) → browsers match rows by it.
const publicEvent = ({ id, env, key, ts, ean, batch, at }) => ({ id, env, key: key ?? env, ts, ean, batch, at });

function ensureRunning() {
  if (timer) return;
  // Fresh start (boot or after idle): first tick only marks what exists as seen.
  primed = false;
  prints = null;
  bookmark = Date.now();
  runStart = bookmark;
  failures = 0;
  timer = setTimeout(tick, 0);
}

async function collect() {
  const now = Date.now();
  const recent = await repo.live.since(Math.min(bookmark, now) - OVERLAP_MS);
  for (const [id, at] of seen) if (now - at > SEEN_MS) seen.delete(id);

  const fresh = recent.filter((d) => !seen.has(d.id));
  for (const d of recent) bookmark = Math.max(bookmark, parseInt(d.id.slice(0, 8), 16) * 1000);

  if (!primed) {
    for (const d of fresh) seen.set(d.id, now);
    primed = true;
    return [];
  }

  for (const d of fresh) seen.set(d.id, now);
  return fresh.map((d) => ({ ...d, stores: [d.client], at: now }));
}

/** Split team: captures handed to a member since the last tick (after the SDK-edit wait, or swapped). */
async function collectAssigned() {
  const now = Date.now();
  const list = (await repo.live.assignedSince(now - 2 * OVERLAP_MS - POLL_MS)).filter((e) => !seen.has(`${e.id}>${e.to}`));
  for (const e of list) seen.set(`${e.id}>${e.to}`, now);
  return list.map((e) => ({ ...e, stores: [e.client], at: now }));
}

/** Compare fingerprints with last tick → edited captures [{ env, key, stores }]. */
async function detectEdits() {
  const since = Date.now() - EDIT_WINDOW_MS;
  const list = await repo.live.prints(since, EDIT_LIMIT);
  const next = new Map(list.map((p) => [p.id, p]));
  const prev = prints;
  prints = next;
  if (!prev) return [];
  const edited = new Map(); // row key → capture
  for (const [id, p] of next) {
    const old = prev.get(id);
    if (old && old.hash !== p.hash) edited.set(p.key, { env: p.env, key: p.key, stores: [p.client] });
  }
  return [...edited.values()];
}

async function tick() {
  timer = null;
  if (!isActive()) return; // nobody watching → stop; next poll restarts
  try {
    await split?.assignNow().catch((e) => console.warn(`[split] assign failed: ${e.message}`));
    const first = !primed;
    const events = await collect();
    const handed = await collectAssigned(); // first tick: only marks as seen
    if (!first) events.push(...handed);
    const edited = await detectEdits();
    failures = 0;
    if (edited.length) {
      const now = Date.now();
      const ups = edited.map((e) => ({ ...e, at: now }));
      updBuffer = [...updBuffer.filter((u) => now - u.at < BUFFER_MS), ...ups];
      for (const fn of listeners) fn([]); // status/order may change → drop cached id lists
    }
    if (events.length) {
      const now = Date.now();
      buffer = [...buffer.filter((e) => now - e.at < BUFFER_MS), ...events];
      repo.live.onAnnounced(events); // before browsers ask → their reload sees the new captures
      for (const fn of listeners) fn(events);
    }
  } catch (e) {
    failures = Math.min(failures + 1, MAX_BACKOFF);
    console.warn(`[live] poll failed (${failures}): ${e.message}`);
  }
  timer = setTimeout(tick, POLL_MS * 2 ** Math.min(failures, 3));
}

/**
 * GET /api/live/events?since=<server ms of last answer>
 * → new captures + edited captures since then; `stale` = gap we can't fill (browser reloads lists).
 */
export async function poll(req, res) {
  // Paused: no DB poller. Browsers get an empty answer and are told to ask again in 10 min.
  if (!env.EXTRAS_ON) {
    return res.set('Cache-Control', 'no-store').json({ now: Date.now(), interval: 10 * 60_000, events: [], updated: [], changed: false, stale: false });
  }
  lastPoll = Date.now();
  ensureRunning();
  const since = Number(req.query.since) || 0;
  const stale = !!since && (since < runStart || Date.now() - since > BUFFER_MS);
  const visible = async (list) => (since && !stale ? await repo.live.visibleTo(req.user, list) : []);
  const events = (await visible(buffer.filter((e) => e.at > since))).map(publicEvent);
  const updated = [...new Set((await visible(updBuffer.filter((u) => u.at > since))).map((u) => u.key ?? u.env))];
  if (!since) await repo.live.visibleTo(req.user, []); // 401 if inactive, warms scope cache
  res.set('Cache-Control', 'no-store').json({
    now: Date.now(),
    interval: POLL_MS,
    events,
    updated,
    changed: false, // deletions not watched any more; field kept for older browsers
    stale,
  });
}

/** Stop the poller on shutdown. */
export function closeAll() {
  if (timer) clearTimeout(timer);
  timer = null;
}

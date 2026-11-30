/**
 * Confidence-alert worker — always running, independent of browser connections.
 *
 * Every 15 s:
 *   Scans session_results (edited=true, updated_at > bookmark)
 *   → joins metadata.colors via metadata_id
 *   → any edited field color "green" (AI was confident but user overrode it)
 *   → upserts into the `alerts` collection (session_result_id = unique key → safe on restart)
 *
 * Change stream on `alerts` (requires replica set — optional, falls back gracefully):
 *   New alert inserted → alertAt timestamp updated → next /live/events carries alertSince=true
 *   → open browsers invalidate their alert query → badge updates within 15 s.
 *
 * "Always running" = alerts accumulate even when no browser is open.
 * On startup: processes the last 25 h (1 h overlap over the 24 h edit window) — idempotent.
 */
import { env } from '../config/env.js';
import { repo } from '../repos/index.js';

const POLL_MS = 15_000;
const WINDOW_MS = 25 * 3600_000;
const MAX_BACKOFF = 8;

let timer = null;
let changeStream = null;
let failures = 0;
let bookmark = 0;   // ms of latest updated_at seen across all scanned session_results
let alertAt = 0;    // ms when the last alert was inserted — read by services/live.js

/** Server timestamp of the last alert insert. Used by /live/events to tell browsers. */
export const getAlertAt = () => alertAt;

async function tick() {
  timer = null;
  try {
    const { latestAt, hasNew } = await repo.alerts.processEdits(bookmark);
    if (latestAt) bookmark = latestAt;
    if (hasNew) alertAt = Date.now();
    failures = 0;
  } catch (e) {
    failures = Math.min(failures + 1, MAX_BACKOFF);
    console.warn(`[alerts] tick failed (${failures}): ${e.message}`);
  }
  timer = setTimeout(tick, POLL_MS * 2 ** Math.min(failures, 3));
}

export async function startAlertWorker() {
  if (env.DATA_SOURCE !== 'mongo') return;
  bookmark = Date.now() - WINDOW_MS; // process last 25 h on startup
  failures = 0;
  timer = setTimeout(tick, 0);

  // Optional: change stream so open browsers learn of new alerts within seconds.
  try {
    changeStream = repo.alerts.watchInserts((at) => { alertAt = at; });
    console.log('[alerts] change stream watching');
  } catch (e) {
    // Standalone mongod (no replica set) → polling is the only delivery channel.
    console.warn(`[alerts] change stream unavailable — using poll only: ${e.message}`);
  }
}

export function stopAlertWorker() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (changeStream) { changeStream.close().catch(() => {}); changeStream = null; }
}

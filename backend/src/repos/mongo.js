/**
 * MongoDB repo over the main QCR app collections.
 *   environment — one doc per capture (env_id, store_id, …)
 *   metadata    — OCR reads, several per capture; row values = first non-null by newest timestamp
 *                 NEW scans (engine v3, have `started_at`): one doc per scan session, own `client`, `best_images`;
 *                 ONE ROW PER request_id (2026-12-04): retakes → picked scan (is_recapture first, then latest
 *                 started_at); its _id = session_results.metadata_id → values. Old captures (no request_id) → row per env_id.
 *   session_results — per scan (metadata_id → metadata._id): predicted + edited_values (SDK + dashboard edits)
 *   users       — login (scrypt); access by assigned clients (users.clients), NHQ sees all
 *   store       — store ids (field `id`)
 * PD = true (source.js) → all of it comes from the backup collection `prod_data` instead (see source.js).
 * Edits write to the NEWEST metadata doc of a capture; previous values pushed to annotation_history.
 */
import dns from 'node:dns';
import { MongoClient, ObjectId } from 'mongodb';
import { env } from '../config/env.js';
import { SDK_EDITOR, computeEditStats, diffFields, editedPage } from '../lib/editStats.js';
import { computeAccuracy } from '../lib/accuracy.js';
import { HttpError } from '../lib/httpError.js';
import { clientsOf, isSuperAdmin, roleKey } from '../lib/permissions.js';
import { IST_OFFSET_MS, istDay, istWindow } from '../lib/istDay.js';
import { NEAR_EXPIRY_PCT, getStatus, startOfToday, toISODate } from '../lib/status.js';
import { NONE_KEY } from '../lib/validation.js';
import { safeDecode } from '../lib/safeDecode.js';
import { qcrReportProducts, qcrReportSummary } from './qcrReport.js';
import { PD, RESULTS, SCANS, dash, dashed, flat, resultOf, srExpr, streamUrl, summaryName } from './source.js';

const ACCESS_TTL_MS = 60_000;

let client;
let db;
const col = (n) => db.collection(n);
/** Raw db handle for sibling modules (repos/admin.js). */
export const getDb = () => db;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── Access ────────────────────────────────────────────────────────────────
const accessCache = new Map(); // userId → { at, rows, envIds }
/**
 * Drop cached store scope (user's stores/role/status changed, team / assignments moved). No id = everyone.
 * Full: owner list re-read from scratch (owners may have changed, not only been added).
 */
export const clearAccessCache = (userId) => {
  if (userId) {
    clearResults();
    return accessCache.delete(userId);
  }
  refreshAccess();
  ownerCache = null;
};

/**
 * Light refresh after new captures / auto-assign: per-user scopes rebuilt on next ask, but the shared lists
 * (stores, scans, owners) only read what's new since last time — not whole collections every 30s.
 */
export const refreshAccess = () => {
  accessCache.clear();
  if (scanCache) scanCache.at = 0;
  if (envCache) envCache.at = 0;
  if (ownerCache) ownerCache.at = 0;
};

/** Shared lists: full re-read this often (catches edits / removals the "only new" reads can't see). */
const FULL_MS = 15 * 60_000;

/**
 * Split team: env_id → Set of owner ids (only assigned captures; owners are per request → a capture with
 * 2 requests can have 2 owners). Shared, cached 1 min. Refresh reads only docs assigned since last read
 * (assigned_at); owner MOVES go through clearAccessCache() → full re-read.
 */
/**
 * Put a fresh list read in the cache. Request (force false): in right away, like before.
 * Background refresh (force true): old list keeps answering until the new one is ready → no request waits.
 */
function swapIn(force, next, ready, get, set) {
  if (force && get()) {
    ready.then(() => set(next), () => {}); // failed → old list stays, retried next round
    return ready;
  }
  set(next);
  ready.catch(() => get() === next && set(null));
  return ready;
}

/** Keep the shared access lists warm: re-read every 45 s in the background (cache lives 60 s). */
function warmAccess() {
  const run = () =>
    Promise.all([owners(true), envRows(true), scanEnvs(true), loadSuperseded()]).catch((e) => console.warn(`[repo] access warm failed: ${e.message}`));
  run();
  setInterval(run, 45_000).unref();
}

let ownerCache = null; // { at, fullAt, since: Date | null, map: Map | null, ready: Promise<Map> }
function owners(force = false) {
  if (!force && ownerCache && Date.now() - ownerCache.at < ACCESS_TTL_MS) return ownerCache.ready;
  const prev = ownerCache && Date.now() - ownerCache.fullAt < FULL_MS ? ownerCache : null;
  const next = { at: Date.now(), fullAt: prev ? prev.fullAt : Date.now(), since: null, map: null, ready: null };
  next.ready = (prev ? prev.ready : Promise.resolve(null))
    .then(() => {
      const since = prev?.since ?? null;
      next.since = new Date(Date.now() - 2 * 60_000); // overlap: writes landing slightly late
      return col(SCANS)
        .find(
          dashed({ assigned_to: { $exists: true }, ...(since ? { assigned_at: { $gte: since } } : {}) }),
          { projection: { _id: 0, env_id: 1, [dash('assigned_to')]: 1 } },
        )
        .map(flat)
        .toArray();
    })
    .then((docs) => {
      const m = prev?.map ?? new Map(); // only ever grows between full reads → safe to add in place
      for (const d of docs) (m.get(d.env_id) ?? m.set(d.env_id, new Set()).get(d.env_id)).add(String(d.assigned_to));
      next.map = m;
      return m;
    });
  return swapIn(force, next, next.ready, () => ownerCache, (v) => (ownerCache = v));
}

/**
 * Old-schema captures: environment rows { env_id, client_name, named } (named = client_name is text).
 * Shared, cached 1 min; refresh reads only new docs (_id order); whole collection again every 15 min.
 */
let envCache = null; // { at, fullAt, lastId, list, ready: Promise<list> }
function envRows(force = false) {
  if (PD) return Promise.resolve([]); // backup: every capture carries its own client
  if (!force && envCache && Date.now() - envCache.at < ACCESS_TTL_MS) return envCache.ready;
  const prev = envCache && Date.now() - envCache.fullAt < FULL_MS ? envCache : null;
  const next = { at: Date.now(), fullAt: prev ? prev.fullAt : Date.now(), lastId: null, list: null, ready: null };
  next.ready = (prev ? prev.ready : Promise.resolve(null))
    .then(() => {
      next.lastId = prev?.lastId ?? null;
      return col('environment')
        .find(next.lastId ? { _id: { $gt: next.lastId } } : {}, { projection: { env_id: 1, client_name: 1 } })
        .sort({ _id: 1 })
        .toArray();
    })
    .then((docs) => {
      if (docs.length) next.lastId = docs[docs.length - 1]._id;
      const add = docs.map((d) => ({ env_id: d.env_id, client_name: d.client_name, named: typeof d.client_name === 'string' }));
      next.list = [...(prev?.list ?? []), ...add];
      return next.list;
    });
  return swapIn(force, next, next.ready, () => envCache, (v) => (envCache = v));
}

/**
 * New-schema scans (have started_at): env_id → client (metadata.client). Shared by all users, cached 1 min.
 * Refresh reads only docs newer than the last one seen (_id order); whole collection again every 15 min.
 */
const SCAN_FULL_MS = 15 * 60_000;
let scanCache = null; // { at, fullAt, lastId, map: Map<env, client>, rows: Promise<{ env, client }[]> }
function scanEnvs(force = false) {
  if (!force && scanCache && Date.now() - scanCache.at < ACCESS_TTL_MS) return scanCache.rows;
  const prev = scanCache && Date.now() - scanCache.fullAt < SCAN_FULL_MS ? scanCache : null;
  const next = { at: Date.now(), fullAt: prev ? prev.fullAt : Date.now(), lastId: null, map: null, rows: null };
  next.rows = (prev ? prev.rows : Promise.resolve(null))
    .then(() => {
      next.lastId = prev?.lastId ?? null; // read after prev finished (its lastId is set then)
      return col(SCANS)
        .find(
          { ...(PD ? {} : { started_at: { $exists: true } }), ...(next.lastId ? { _id: { $gt: next.lastId } } : {}) },
          { projection: { env_id: 1, [PD ? 'client_name' : 'client']: 1 } },
        )
        .sort({ _id: 1 })
        .map(flat)
        .toArray();
    })
    .then((docs) => {
      const m = new Map(prev?.map ?? []); // newest scan wins (sorted by insert)
      for (const d of docs) if (d.env_id) m.set(d.env_id, clientKey(d.client));
      if (docs.length) next.lastId = docs[docs.length - 1]._id;
      next.map = m;
      return [...m].map(([env, client]) => ({ env, client }));
    });
  return swapIn(force, next, next.rows, () => scanCache, (v) => (scanCache = v));
}

/** Client key of a capture: environment.client_name trimmed + lowercased; '' = no client. */
const clientKey = (v) => String(v ?? '').trim().toLowerCase();

/**
 * Per-user scope by CLIENT (stores ignored). Cached 1 min.
 *   NHQ (super admin) → every capture, incl. captures with no client.
 *   Split team member → every client: old (unassigned) captures + captures assigned to them (repos/split.js).
 *   Others → captures whose environment.client_name is in users.clients. None assigned → nothing.
 * clientKeys: null = all; else Set of client keys → live capture events (services/live.js).
 */
async function scope(userId, fresh = false) {
  const hit = accessCache.get(userId);
  if (!fresh && hit && Date.now() - hit.at < ACCESS_TTL_MS) return hit;
  const user = await col('users').findOne({ id: userId }, { projection: { role: 1, status: 1, clients: 1, split_team: 1 } });
  if (!user || user.status === false) throw new HttpError(401, 'Account not active');
  const superAdmin = isSuperAdmin(roleKey(user.role));
  const member = !superAdmin && user.split_team === true;
  if (member) {
    const [raw, scans, own] = await Promise.all([envRows(), scanEnvs(), owners()]);
    const rows = [...raw.filter((r) => r.env_id).map((r) => ({ env: r.env_id, client: clientKey(r.client_name), old: true })), ...scans].filter((r) => {
      const o = own.get(r.env);
      return !o || o.has(userId);
    });
    const s = { at: Date.now(), rows, envIds: rows.map((r) => r.env), envSet: new Set(rows.map((r) => r.env)), own, clientKeys: null, superAdmin, member };
    accessCache.set(userId, s);
    return s;
  }
  const mine = clientsOf(user).map(clientKey);
  const [raw, scans] =
    superAdmin || mine.length
      ? await Promise.all([envRows().then((list) => (superAdmin ? list : list.filter((r) => r.named))), scanEnvs()])
      : [[], []];
  const allowed = new Set(mine);
  // Old captures: client from environment. New scans: client from their own metadata doc.
  const rows = [...raw.filter((r) => r.env_id).map((r) => ({ env: r.env_id, client: clientKey(r.client_name), old: true })), ...scans].filter(
    (r) => superAdmin || allowed.has(r.client),
  );
  const s = { at: Date.now(), rows, envIds: rows.map((r) => r.env), clientKeys: superAdmin ? null : allowed, superAdmin };
  accessCache.set(userId, s);
  return s;
}

const allowedEnvIds = async (userId) => (await scope(userId)).envIds;

/** Allowed env ids narrowed by client filter. NONE_KEY = captures with no client (super admin only). */
async function scopedEnvIds(userId, { client } = {}) {
  const s = await scope(userId);
  const c = client === NONE_KEY ? '' : clientKey(client);
  const ids = client ? s.rows.filter((r) => r.client === c).map((r) => r.env) : [...s.envIds];
  // Split team member: rows (requests) owned by others are dropped in rowStages / tsStages.
  if (s.member) ids.member = userId;
  // Queries never carry the full capture-id list (one id per capture → 200k+ ids, MBs per query):
  //   NHQ / member, no client picked → no scope filter at all ("unassigned or mine" for members = memberStage).
  //   Otherwise → match the row's own client (new scans) + env ids of OLD captures of those clients only.
  if (!client && (s.superAdmin || s.member)) ids.anyEnv = true;
  else {
    const keys = client ? [c] : [...(s.clientKeys ?? [])];
    const oldEnvs = s.rows.filter((r) => r.old && (!client || r.client === c)).map((r) => r.env);
    ids.match = { keys, oldEnvs };
  }
  return ids;
}

/** Row's client key (new scans: metadata.client, trimmed + lowercased like clientKey()). Needs clRaw from $group. */
const clientExprOf = (field) => ({ $toLower: { $trim: { input: { $convert: { input: field, to: 'string', onError: '', onNull: '' } } } } });
const rowClient = clientExprOf('$clRaw');

/** Same scope on RAW metadata docs (no grouping) — calendar dots. */
function rawScopeStage(envIds) {
  if (!envIds || envIds.anyEnv) return [];
  if (envIds.match) {
    const { keys, oldEnvs } = envIds.match;
    return [
      {
        $match: {
          $or: [
            { $expr: { $and: [{ $ne: [{ $ifNull: [PD ? '$created_at' : '$started_at', null] }, null] }, { $in: [clientExprOf(PD ? '$client_name' : '$client'), keys] }] } },
            ...(oldEnvs.length ? [{ env_id: { $in: oldEnvs } }] : []),
          ],
        },
      },
    ];
  }
  return [{ $match: { env_id: { $in: envIds } } }];
}

/** Scope filter on grouped rows (needs env, latestScan, clRaw). See scopedEnvIds. */
function scopeStage(envIds) {
  if (!envIds || envIds.anyEnv) return [];
  if (envIds.match) {
    const { keys, oldEnvs } = envIds.match;
    return [
      {
        $match: {
          $or: [
            { $expr: { $and: [{ $ne: [{ $ifNull: ['$latestScan', null] }, null] }, { $in: [rowClient, keys] }] } },
            ...(oldEnvs.length ? [{ env: { $in: oldEnvs } }] : []),
          ],
        },
      },
    ];
  }
  return [{ $match: { env: { $in: envIds } } }];
}

/** Member only, BEFORE grouping: drop docs owned by someone else → far fewer rows to group / join. */
const memberPre = (envIds) => (envIds?.member ? [{ $match: { $or: [dashed({ assigned_to: envIds.member }), dashed({ assigned_to: null })] } }] : []);

/**
 * Member only: request rows owned by someone else out (unassigned old rows stay).
 * Brand-new unassigned rows wait ~2 min for the SDK edit before they get an owner (repos/split.js) → hidden meanwhile,
 * else two people could open the same one. Still no owner after 10 min (kept shared / sharing down) → shown to all.
 */
const HOLD_MS = 10 * 60_000;
const memberStage = (envIds) =>
  envIds?.member
    ? [
        {
          $match: {
            $or: [
              { assignee: envIds.member },
              { assignee: null, firstId: { $not: { $gte: ObjectId.createFromTime(Math.floor((Date.now() - HOLD_MS) / 1000)) } } },
            ],
          },
        },
      ]
    : [];

async function assertCanAccess(userId, envId) {
  if (!(await allowedEnvIds(userId)).includes(envId)) {
    // Fresh capture may postdate cache → retry once uncached.
    if (!(await scope(userId, true)).envIds.includes(envId)) throw new HttpError(404, 'Document not found');
  }
}

// ── Scan timings (CSV detail) ────────────────────────────────────────────
const isoOrNull = (v) => {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
};

/**
 * New scans → request_id, started_at, finished_at, latency_ms of the shown scan (same pick as the list:
 * retake first, then latest). Row ids = request_id. Plain find + JS pick (no Cosmos quirks). Old captures stay without.
 */
async function addScanTimings(rows) {
  const ids = rows.map((r) => r.id);
  const latest = new Map();
  if (PD) {
    // Row id = env_id, latest doc. The backup has no finish time / latency.
    for (let i = 0; i < ids.length; i += 1000) {
      const docs = await col(SCANS)
        .find({ env_id: { $in: ids.slice(i, i + 1000) } }, { projection: { _id: 0, env_id: 1, request_id: 1, created_at: 1 } })
        .toArray();
      for (const d of docs) if (!latest.has(d.env_id) || d.created_at > latest.get(d.env_id).created_at) latest.set(d.env_id, d);
    }
    for (const r of rows) {
      const d = latest.get(r.id);
      Object.assign(r, { envId: r.id, requestId: String(d?.request_id ?? '').trim() || null, startedAt: d ? isoOrNull(d.created_at) : null, finishedAt: null, latencyMs: null });
    }
    return;
  }
  const rank = (d) => [d.is_recapture ? 1 : 0, new Date(d.started_at).getTime() || 0];
  const better = (a, b) => { const [x, y] = [rank(a), rank(b)]; return x[0] !== y[0] ? x[0] > y[0] : x[1] > y[1]; };
  for (let i = 0; i < ids.length; i += 1000) {
    const docs = await col(SCANS)
      .find(
        { request_id: { $in: ids.slice(i, i + 1000) }, started_at: { $exists: true } },
        { projection: { _id: 0, env_id: 1, request_id: 1, is_recapture: 1, started_at: 1, finished_at: 1, latency_ms: 1 } },
      )
      .toArray();
    for (const d of docs) {
      const k = String(d.request_id);
      const cur = latest.get(k);
      if (!cur || better(d, cur)) latest.set(k, d);
    }
  }
  for (const r of rows) {
    const d = latest.get(r.id);
    r.envId = d?.env_id != null ? String(d.env_id) : r.id; // no scan found → old capture, row id = env_id
    r.requestId = d?.request_id != null ? String(d.request_id) : null;
    r.startedAt = d ? isoOrNull(d.started_at) : null;
    r.finishedAt = d ? isoOrNull(d.finished_at) : null;
    r.latencyMs = d && d.latency_ms && typeof d.latency_ms === 'object' ? d.latency_ms : null;
  }
}

// ── Aggregation ──────────────────────────────────────────────────────────
const firstNonNull = (arr) => ({ $arrayElemAt: [{ $filter: { input: arr, cond: { $ne: ['$$this', null] } } }, 0] });
const toDate = (x) => ({ $convert: { input: x, to: 'date', onError: null, onNull: null } });

/** metadata docs → one row per request_id (old captures without one: per env_id), with status. */
const RAW_FIELDS = ['env_id', 'request_id', 'client', 'assigned_to', 'timestamp', 'started_at', 'is_recapture', 'img_url', 'best_images', 'mrp', 'mfg_date', 'expiry_date', 'batch_no', 'ean', 'edited_by', 'edited_at', 'annotation_version', 'annotation_history'];

// ── New scans: text values from session_results ("01-07-2026", "01/11/2024", "N/A") ──
/** "", "N/A", "NA", "null", "none" → null. */
const textOrNull = (x) => ({
  $cond: [{ $in: [{ $toUpper: { $trim: { input: { $ifNull: [{ $toString: x }, ''] } } } }, ['', 'N/A', 'NA', 'NULL', 'NONE']] }, null, x],
});
/**
 * "DD-MM-YYYY" / "DD/MM/YYYY" / "DD.MM.YYYY" → Date (UTC midnight); anything else → null.
 * Rebuilt as ISO "YYYY-MM-DD" + $convert: Cosmos $dateFromString gives random/mixed results when used
 * several times in one stage (values swapped between fields run to run).
 */
const dmyDate = (x) => ({
  $let: {
    vars: {
      s: {
        $ifNull: [
          { $replaceAll: { input: { $replaceAll: { input: { $toString: x }, find: '/', replacement: '-' } }, find: '.', replacement: '-' } },
          '',
        ],
      },
    },
    in: {
      $cond: [
        { $regexMatch: { input: '$$s', regex: '^\\d{2}-\\d{2}-\\d{4}$' } },
        {
          $convert: {
            input: { $concat: [{ $substrCP: ['$$s', 6, 4] }, '-', { $substrCP: ['$$s', 3, 2] }, '-', { $substrCP: ['$$s', 0, 2] }] },
            to: 'date',
            onError: null,
            onNull: null,
          },
        },
        null,
      ],
    },
  },
});
const IS_SCAN = { $ne: [{ $ifNull: ['$scanId', null] }, null] };
/**
 * Batch shown on a scan. A dashboard batch is typed by a person: only '' / 'N/A' (the ⦸ Blank button) is blank,
 * so a batch that really reads "NA" / "NONE" stays text. Model / SDK batch keep the textOrNull rule.
 */
const DASH_BATCH = '$sr.dashboard_edited_values.batch';
const scanBatch = {
  $cond: [
    { $eq: [{ $type: DASH_BATCH }, 'missing'] },
    textOrNull('$sdk.batch'),
    { $cond: [{ $in: [{ $trim: { input: { $ifNull: [{ $toString: DASH_BATCH }, ''] } } }, ['', 'N/A']] }, null, DASH_BATCH] },
  ],
};
/**
 * Row key of a metadata doc: request_id (text) when set, else env_id (old captures).
 * Retakes of one request → one row; a request id shared by several captures (junk ids) → one row too.
 */
const ROW_KEY = PD ? '$env_id' : {
  $cond: [{ $in: [{ $ifNull: ['$request_id', ''] }, ['']] }, '$env_id', { $toString: '$request_id' }],
};
/** Capture (env_id) of a grouped row: the picked scan's, else the old capture's own. */
const ROW_ENV = { $ifNull: ['$latestScan.env', '$envAny'] };
/** Text → number (null if not a number). Text → trimmed upper case ('' if missing). */
const toNum = (x) => ({ $convert: { input: x, to: 'double', onError: null, onNull: null } });
const normText = (x) => ({ $toUpper: { $trim: { input: { $ifNull: [{ $toString: x }, ''] } } } });

/** Editor name for edits made outside this dashboard (root ≠ predicted, no edited_by). */
export const STORE_USER = SDK_EDITOR;

/** Original OCR values. Docs without `predicted` → own root values (= unedited). */
const predictedOf = {
  $cond: [
    { $eq: [{ $type: '$predicted' }, 'object'] },
    '$predicted',
    { mrp: '$mrp', mfg_date: '$mfg_date', expiry_date: '$expiry_date', batch_no: '$batch_no' },
  ],
};

/**
 * Index-friendly pre-filter on raw capture times, run BEFORE $group (uses timestamp / started_at indexes).
 * Padded 1 day each side so retakes of a request just across the edge still group together;
 * the exact IST-day filter on the grouped `ts` still runs after.
 */
const PAD_MS = 24 * 60 * 60 * 1000;
function rawTimeMatch(from, to) {
  const w = istWindow(from, to);
  const range = { $gte: new Date(w.start.getTime() - PAD_MS), $lte: new Date(w.end.getTime() + PAD_MS) };
  if (PD) return { $match: { created_at: range, ...(superseded.length ? { _id: { $nin: superseded } } : {}) } };
  return { $match: { $or: [{ timestamp: range }, { started_at: range }] } };
}

/**
 * Backup data: older docs whose env_id has a newer doc more than a day later. The 1-day padding can't see that
 * newer doc, so these few are left out by id (else the capture would also show on its old day).
 */
let superseded = [];
async function loadSuperseded() {
  if (!PD) return;
  const groups = await col(SCANS)
    .aggregate(
      [
        { $group: { _id: '$env_id', first: { $min: '$created_at' }, last: { $max: '$created_at' } } },
        { $match: { $expr: { $gt: [{ $subtract: ['$last', '$first'] }, PAD_MS] } } },
      ],
      { allowDiskUse: true },
    )
    .toArray();
  const last = new Map(groups.map((g) => [g._id, g.last.getTime()]));
  const docs = await col(SCANS).find({ env_id: { $in: [...last.keys()] } }, { projection: { env_id: 1, created_at: 1 } }).toArray();
  superseded = docs.filter((d) => last.get(d.env_id) - d.created_at.getTime() > PAD_MS).map((d) => d._id);
}
/** Newest captures only (last N days) → cheap "latest day" lookup. */
function recentMatch(days) {
  const since = new Date(Date.now() - days * PAD_MS);
  if (PD) return { $match: { created_at: { $gte: since } } };
  return { $match: { $or: [{ timestamp: { $gte: since } }, { started_at: { $gte: since } }] } };
}

/**
 * Backup data: prod_data docs → one row per env_id = its latest doc (created_at), with the fields the shared part of
 * rowStages reads. full false = time + owner only.
 */
function pickLatest(envIds, { from, to } = {}, full = true) {
  return [
    ...(from ? [rawTimeMatch(from, to)] : []),
    ...memberPre(envIds),
    ...(full ? [] : [{ $project: { env_id: 1, created_at: 1, client_name: 1, [dash('assigned_to')]: 1 } }]),
    {
      $group: {
        _id: '$env_id',
        pick: { $max: { t: '$created_at', id: '$_id', d: '$$ROOT' } },
        firstId: { $min: '$_id' },
        assignee: { $max: `$${dash('assigned_to')}` },
      },
    },
    { $addFields: { ts: '$pick.t', env: '$_id', clRaw: '$pick.d.client_name', latestScan: { t: '$pick.t', id: '$pick.id' } } },
    ...scopeStage(envIds),
    ...memberStage(envIds),
    ...(full
      ? [
          ...(from ? [{ $match: { ts: { $gte: istWindow(from, to).start, $lte: istWindow(from, to).end } } }] : []),
          {
            $project: {
              ts: 1, env: 1, assignee: 1,
              scanId: '$pick.id',
              recaptured: { $eq: ['$pick.d.is_recapture', true] },
              eans: ['$pick.d.ean'],
              sr: srExpr('$pick.d'),
            },
          },
        ]
      : []),
  ];
}

/**
 * Capture time only (same `ts` + grouping as rowStages) → one row { _id: row key, ts }.
 * Calendar dots / latest day: no session_results lookup, no values → much cheaper.
 */
function tsStages(envIds, { from, to } = {}) {
  if (PD) return [...pickLatest(envIds, { from, to }, false), { $project: { ts: 1 } }];
  return [
    ...(from ? [rawTimeMatch(from, to)] : []),
    ...memberPre(envIds),
    { $project: { env_id: 1, request_id: 1, timestamp: 1, started_at: 1, is_recapture: 1, assigned_to: 1, client: 1 } },
    {
      $group: {
        _id: ROW_KEY,
        ts: { $max: '$timestamp' },
        envAny: { $first: '$env_id' },
        firstId: { $min: '$_id' },
        assignee: { $max: '$assigned_to' },
        clRaw: { $max: '$client' },
        latestScan: {
          $max: {
            $cond: [
              { $ifNull: ['$started_at', false] },
              { recapture: { $cond: [{ $ifNull: ['$is_recapture', false] }, 1, 0] }, t: '$started_at', env: '$env_id' },
              null,
            ],
          },
        },
      },
    },
    { $addFields: { env: ROW_ENV } },
    ...scopeStage(envIds),
    ...memberStage(envIds),
    { $project: { ts: { $ifNull: ['$ts', '$latestScan.t'] } } },
  ];
}

/**
 * metadata docs → one row per request_id (old captures: per env_id), with status. Several docs of one request
 * (retakes) → the picked scan: is_recapture first, then latest started_at; its _id = session_results.metadata_id.
 * envIds = scope from scopedEnvIds (no filter / own client + old env ids / env id list), applied after group (scopeStage).
 */
function rowStages(envIds, { from, to } = {}) {
  const today = startOfToday();
  const head = PD ? pickLatest(envIds, { from, to }) : [
    ...(from ? [rawTimeMatch(from, to)] : []),
    ...memberPre(envIds),
    { $project: { ...Object.fromEntries(RAW_FIELDS.map((f) => [f, 1])), pred: predictedOf } },
    { $sort: { env_id: 1, timestamp: -1 } },
    {
      $group: {
        _id: ROW_KEY,
        envAny: { $first: '$env_id' },
        ts: { $first: '$timestamp' },
        img: { $first: '$img_url' },
        // New scans: prefer is_recapture=true first, then latest started_at.
        // $max on the object compares fields in order: recapture (1 > 0) wins, then t (ISO date).
        latestScan: {
          $max: {
            $cond: [
              { $ifNull: ['$started_at', false] },
              {
                recapture: { $cond: [{ $ifNull: ['$is_recapture', false] }, 1, 0] },
                t: '$started_at',
                id: '$_id',
                env: '$env_id',
                imgs: '$best_images',
              },
              null,
            ],
          },
        },
        editedBy: { $first: '$edited_by' },
        editedAt: { $first: '$edited_at' },
        firstId: { $min: '$_id' },
        assignee: { $max: '$assigned_to' },
        clRaw: { $max: '$client' },
        version: { $first: '$annotation_version' },
        history: { $first: '$annotation_history' },
        mrps: { $push: '$mrp' },
        mfgs: { $push: '$mfg_date' },
        exps: { $push: '$expiry_date' },
        batches: { $push: '$batch_no' },
        eans: { $push: '$ean' },
        pMrps: { $push: '$pred.mrp' },
        pMfgs: { $push: '$pred.mfg_date' },
        pExps: { $push: '$pred.expiry_date' },
        pBatches: { $push: '$pred.batch_no' },
      },
    },
    {
      $addFields: {
        ts: { $ifNull: ['$ts', '$latestScan.t'] },
        scanId: { $ifNull: ['$latestScan.id', null] },
        images: '$latestScan.imgs',
        env: ROW_ENV,
        // Picked scan is a retake → small "Recaptured" flag.
        recaptured: { $eq: ['$latestScan.recapture', 1] },
      },
    },
    ...scopeStage(envIds),
    ...memberStage(envIds),
    // Date filter on capture time (latest read), IST days.
    ...(from ? [{ $match: { ts: { $gte: istWindow(from, to).start, $lte: istWindow(from, to).end } } }] : []),
    // New scans → their session_results doc (indexed metadata_id). Old rows have scanId null → no match.
    { $lookup: { from: 'session_results', localField: 'scanId', foreignField: 'metadata_id', as: 'sr' } },
    { $addFields: { sr: { $arrayElemAt: ['$sr', 0] } } },
  ];
  return [
    ...head,
    // sdk = predicted + SDK edits (edited_values). cur = sdk + dashboard edits (dashboard wins).
    { $addFields: { sdk: { $mergeObjects: [{ $ifNull: ['$sr.predicted', {}] }, { $ifNull: ['$sr.edited_values', {}] }] } } },
    { $addFields: { cur: { $mergeObjects: ['$sdk', { $ifNull: ['$sr.dashboard_edited_values', {}] }] } } },
    {
      $project: {
        ts: 1, img: 1, version: 1, history: 1, images: 1, srImages: { $ifNull: ['$sr.best_images', null] }, assignee: 1, scanId: 1, env: 1, recaptured: 1,
        scan: IS_SCAN,
        noResult: { $and: [IS_SCAN, { $eq: [{ $type: '$sr' }, 'missing'] }] },
        // Scans: edited_by = dashboard user id (SDK edits leave it unset); time = updated_at once edited.
        editedBy: { $cond: [IS_SCAN, '$sr.edited_by', '$editedBy'] },
        editedAt: { $cond: [IS_SCAN, { $cond: [{ $eq: ['$sr.edited', true] }, '$sr.updated_at', null] }, '$editedAt'] },
        mrp: { $cond: [IS_SCAN, textOrNull('$cur.mrp'), firstNonNull('$mrps')] },
        mfg: { $cond: [IS_SCAN, dmyDate(textOrNull('$cur.mfd')), toDate(firstNonNull('$mfgs'))] },
        exp: { $cond: [IS_SCAN, dmyDate(textOrNull('$cur.exp')), toDate(firstNonNull('$exps'))] },
        batch: { $cond: [IS_SCAN, scanBatch, firstNonNull('$batches')] },
        ean: firstNonNull('$eans'),
        // Original values, flat (Cosmos returns null for $dateFromString inside a nested object) → r.pred in toDto.
        pMrp: { $cond: [IS_SCAN, textOrNull('$sr.predicted.mrp'), firstNonNull('$pMrps')] },
        pMfg: { $cond: [IS_SCAN, dmyDate(textOrNull('$sr.predicted.mfd')), toDate(firstNonNull('$pMfgs'))] },
        pExp: { $cond: [IS_SCAN, dmyDate(textOrNull('$sr.predicted.exp')), toDate(firstNonNull('$pExps'))] },
        pBatch: { $cond: [IS_SCAN, textOrNull('$sr.predicted.batch'), firstNonNull('$pBatches')] },
        // Values after SDK edits only (before dashboard edits).
        sMrp: { $cond: [IS_SCAN, textOrNull('$sdk.mrp'), null] },
        sMfg: { $cond: [IS_SCAN, dmyDate(textOrNull('$sdk.mfd')), null] },
        sExp: { $cond: [IS_SCAN, dmyDate(textOrNull('$sdk.exp')), null] },
        sBatch: { $cond: [IS_SCAN, textOrNull('$sdk.batch'), null] },
        // edited_values holds SDK edits only when the dashboard never wrote there
        // (old dashboard saves went into edited_values + edited_by → left out).
        sdkOwn: {
          $or: [
            { $eq: [{ $ifNull: ['$sr.edited_by', null] }, null] },
            { $eq: [{ $type: '$sr.dashboard_edited_values' }, 'object'] },
          ],
        },
        dashEdited: { $eq: [{ $type: '$sr.dashboard_edited_values' }, 'object'] },
        grnUpdated: { $eq: [{ $type: '$sr.grn.submitted_data' }, 'object'] },
        autoApproved: {
          $and: [
            { $eq: ['$sr.approval.source', 'auto'] },
            { $or: [{ $eq: ['$sr.metadata_status', true] }, { $eq: ['$sr.grn_status', true] }] },
          ],
        },
        // Marked "Invalid data" by a person → out of edit stats + accuracy.
        invalid: { $eq: ['$sr.is_invalid', true] },
        invalidReason: { $ifNull: ['$sr.invalid_reason', null] },
        invalidBy: { $ifNull: ['$sr.invalid_by', null] },
        invalidAt: { $ifNull: ['$sr.invalid_at', null] },
        grnEdited: { $ifNull: ['$sr.grn.edited', false] },
        grnRaw: { $ifNull: ['$sr.grn', null] },
        // Stream pipeline: folder of frames (…/frames/) → played as a short video on the capture page.
        streamUrl: { $ifNull: ['$sr.streaming_url', null] },
        approvalRaw: { $ifNull: ['$sr.approval', null] },
        metaStatus: { $eq: ['$sr.metadata_status', true] },
        grnStatus: { $eq: ['$sr.grn_status', true] },
        // Approved by an annotator's full reading (GRN captures) — may match neither side.
        typedStatus: { $eq: ['$sr.typed_status', true] },
        approved: {
          $or: [{ $eq: ['$sr.metadata_status', true] }, { $eq: ['$sr.grn_status', true] }, { $eq: ['$sr.typed_status', true] }],
        },
      },
    },
    {
      $addFields: {
        // SDK changed a value (by meaning: "109.00" → "109.0" is not a change).
        sdkEdited: {
          $and: [
            '$scan',
            '$sdkOwn',
            {
              $or: [
                { $ne: [toNum('$sMrp'), toNum('$pMrp')] },
                { $ne: [normText('$sBatch'), normText('$pBatch')] },
                { $ne: ['$sMfg', '$pMfg'] },
                { $ne: ['$sExp', '$pExp'] },
              ],
            },
          ],
        },
        status: {
          $switch: {
            branches: [
              { case: { $and: [{ $ne: ['$exp', null] }, { $lt: ['$exp', today] }] }, then: 'expired' },
              {
                case: {
                  $and: [
                    { $ne: ['$exp', null] },
                    { $ne: ['$mfg', null] },
                    { $gt: ['$exp', '$mfg'] },
                    { $lt: [{ $divide: [{ $subtract: ['$exp', today] }, { $subtract: ['$exp', '$mfg'] }] }, NEAR_EXPIRY_PCT / 100] },
                  ],
                },
                then: 'near_expiry',
              },
            ],
            default: 'ok',
          },
        },
      },
    },
  ];
}

/** List filters that need values from session_results (status, search, drill, Filters button) → full rows needed. */
const VALUE_FILTERS = ['q', 'ean', 'batch', 'grnEdited', 'sdkEdited', 'grnUpdated', 'autoApproved', 'invalid', 'approved', 'todo'];
const canGoLight = (f) => (f.status ?? 'all') === 'all' && !VALUE_FILTERS.some((k) => f[k]);

/**
 * Light page: row keys in list order (newest first) from metadata ONLY (time + ids, no session_results join),
 * then full rows for just those keys. → { keys, total } ; limit Infinity = every key (prev/next order).
 */
async function lightKeys(f, user, { skip = 0, limit = Infinity } = {}) {
  const envIds = await scopedEnvIds(user.id, f);
  if (!envIds.length) return { keys: [], total: 0 };
  const w = f.from ? istWindow(f.from, f.to) : null;
  const head = [...tsStages(envIds, f), ...(w ? [{ $match: { ts: { $gte: w.start, $lte: w.end } } }] : []), { $sort: { ts: -1, _id: -1 } }];
  if (limit === Infinity) {
    const rows = await col(SCANS).aggregate([...head, { $project: { _id: 1 } }], { allowDiskUse: true }).toArray();
    return { keys: rows.map((r) => r._id), total: rows.length };
  }
  const [res] = await col(SCANS)
    .aggregate([...head, { $facet: { total: [{ $count: 'n' }], page: [{ $skip: skip }, { $limit: limit }, { $project: { _id: 1 } }] } }], {
      allowDiskUse: true,
    })
    .toArray();
  return { keys: res.page.map((r) => r._id), total: res.total[0]?.n ?? 0 };
}

/** Full rows for these row keys, in the same order. */
async function rowsByKeys(keys) {
  if (!keys.length) return [];
  const rows = await col(SCANS)
    .aggregate([{ $match: PD ? { env_id: { $in: keys } } : { $or: [{ request_id: { $in: keys } }, { env_id: { $in: keys } }] } }, ...rowStages(), { $match: { _id: { $in: keys } } }], {
      allowDiskUse: true,
    })
    .toArray();
  const at = new Map(rows.map((r) => [String(r._id), r]));
  return keys.map((k) => at.get(String(k))).filter(Boolean);
}

/** Calendar "has captures" answers, 2 min (past days barely change; today's dot shows within 2 min). */
const DAYS_TTL_MS = 2 * 60_000;
const daysCache = new Map(); // key → { at, value: Promise }

function searchStage(q) {
  if (!q) return [];
  const re = new RegExp(escapeRe(q), 'i');
  return [{ $match: { $or: [{ batch: re }, { ean: re }, { _id: re }, { env: re }] } }];
}

/** EAN / batch drill-down. NONE_KEY = missing ('' or null). */
function drillStage({ ean, batch }) {
  const m = (field, v) => (v === NONE_KEY ? { $or: [{ [field]: null }, { [field]: '' }] } : { [field]: v });
  const and = [];
  if (ean) and.push(m('ean', ean));
  if (batch) and.push(m('batch', batch));
  return and.length ? [{ $match: { $and: and } }] : [];
}

const statusCount = (st) => ({ $sum: { $cond: [{ $eq: ['$status', st] }, 1, 0] } });
const keyOf = (field) => ({ $cond: [{ $eq: [{ $ifNull: [field, ''] }, ''] }, NONE_KEY, { $toString: field }] });

/** "Left to do": not finished (approved / invalid / dashboard-edited), same rule as splitFacts(). No result yet = not editable → out. */
const TODO = { noResult: { $ne: true }, approved: { $ne: true }, invalid: { $ne: true }, dashEdited: { $ne: true }, editedBy: null };

/** f.keep = row key that stays even when it no longer fits the filters (its place in the list → prev/next after a save). */
const keeping = (f, stages) => (f.keep ? stages.map((s) => ({ $match: { $or: [s.$match, { _id: f.keep }] } })) : stages);

/** Shared pipeline head: scoped rows + date + search + drill-down. null = nothing in scope. */
async function filteredRows(f, user) {
  const envIds = await scopedEnvIds(user.id, f);
  if (!envIds.length) return null;
  return [
    ...rowStages(envIds, f),
    ...keeping(f, filterStages(f)),
  ];
}

/** Every value filter as its own $match. */
function filterStages(f) {
  return [
    ...searchStage(f.q),
    ...drillStage(f),
    ...(f.todo ? [{ $match: TODO }] : []),
    ...(f.grnEdited ? [{ $match: { grnEdited: true } }] : []),
    // Filters button.
    ...(f.sdkEdited ? [{ $match: { sdkEdited: true } }] : []),
    ...(f.grnUpdated ? [{ $match: { grnUpdated: true } }] : []),
    ...(f.autoApproved ? [{ $match: { autoApproved: true } }] : []),
    ...(f.invalid ? [{ $match: { invalid: true, ...(f.reason ? { invalidReason: f.reason === 'none' ? null : f.reason } : {}) } }] : []),
    ...(f.approved ? [{ $match: { approved: true } }] : []),
  ];
}

const emptyCounts = () => ({ all: 0, ok: 0, near_expiry: 0, expired: 0 });

const iso = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d : null);
const fileOf = (url) => (url ? safeDecode(String(url).split('?')[0].split('/').pop() || '') : '');

/** Raw row values { mrp, mfg, exp, batch } → DTO metadata. */
const metaOf = (v = {}) => ({
  mfgDate: iso(v.mfg) ? toISODate(v.mfg) : '',
  expiryDate: iso(v.exp) ? toISODate(v.exp) : '',
  batchNumber: v.batch != null ? String(v.batch) : '',
  mrp: v.mrp != null && !Number.isNaN(Number(v.mrp)) ? Number(v.mrp) : null,
});

/**
 * Outside edits (other apps write root fields, leave `predicted`, no edited_by/edited_at).
 * First known state (history[0] or current) ≠ predicted → prepend predicted as v0,
 * attribute that change to STORE_USER. Edits after a dashboard save stay undetectable.
 */
function withOutsideEdit(dto, r) {
  const predicted = metaOf({ mrp: r.pMrp, mfg: r.pMfg, exp: r.pExp, batch: r.pBatch });
  const h = dto.history;
  const first = h[0]?.metadata ?? dto.metadata;
  if (!diffFields(predicted, first).length) return dto;
  const v0 = { version: 0, metadata: predicted, editedBy: 'system', editedAt: dto.createdAt };
  if (h.length) {
    const h0 = h[0].editedBy && h[0].editedBy !== 'system' ? h[0] : { ...h[0], editedBy: STORE_USER };
    return { ...dto, history: [v0, h0, ...h.slice(1)] };
  }
  return { ...dto, history: [v0], updatedBy: dto.updatedBy ?? STORE_USER };
}

/** Scan best_images → [{ url, fields }] (fields = mrp | batch | mfd | exp shown on that photo). */
const imagesOf = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((i) => i && typeof i.url === 'string' && i.url)
    .map((i) => ({ url: i.url, fields: Array.isArray(i.fields) ? i.fields.map(String) : [] }));

/** Photos of a scan: session_results.best_images first; none there → metadata.best_images (older scans). */
const scanImages = (r) => {
  const own = imagesOf(r.srImages);
  return own.length ? own : imagesOf(r.images);
};

let auditIndexReady = false;

/** User doc by the id findForLogin returned (`id`, or `_id` for the legacy doc without one). */
const userFilter = (userId) =>
  ObjectId.isValid(userId) && String(new ObjectId(userId)) === userId ? { $or: [{ id: userId }, { _id: new ObjectId(userId) }] } : { id: userId };

/** users.id → display name (scan edited_by holds the user id). Cached 1 min. */
let namesCache = null;
async function userNames() {
  if (namesCache && Date.now() - namesCache.at < ACCESS_TTL_MS) return namesCache.map;
  const docs = await col('users').find({ id: { $exists: true } }, { projection: { _id: 0, id: 1, name: 1, email: 1 } }).toArray();
  const map = new Map(docs.map((u) => [String(u.id), String(u.name || u.email || u.id)]));
  namesCache = { at: Date.now(), map };
  return map;
}

/** GRN upload → DTO metadata shape (dates already ISO). null = no GRN data. */
const grnMeta = (g) =>
  g?.submitted_data
    ? metaOf({
        mrp: g.submitted_data.mrp,
        mfg: g.submitted_data.mfd ? new Date(`${g.submitted_data.mfd}T00:00:00Z`) : null,
        exp: g.submitted_data.exp ? new Date(`${g.submitted_data.exp}T00:00:00Z`) : null,
        batch: g.submitted_data.batch,
      })
    : null;

const APPROVE_FIELDS = ['mfgDate', 'expiryDate', 'batchNumber', 'mrp'];
const blankVal = (v) => v == null || v === '';
const normBatch = (v) => String(v).replace(/\s+/g, '').toUpperCase();

/**
 * Per field: was this source right vs the approved values?
 * true = same, false = different (or gave a value where none is on the photo), null = source has no value (not counted).
 */
function marks(final, src) {
  return Object.fromEntries(
    APPROVE_FIELDS.map((k) => {
      if (!src || blankVal(src[k])) return [k, null];
      if (blankVal(final[k])) return [k, false];
      if (k === 'mrp') return [k, Math.abs(Number(final[k]) - Number(src[k])) < 0.01];
      if (k === 'batchNumber') return [k, normBatch(final[k]) === normBatch(src[k])];
      return [k, final[k] === src[k]];
    }),
  );
}

function toDto(r, names) {
  const ts = iso(r.ts)?.toISOString() ?? new Date(0).toISOString();
  const ean = r.ean != null ? String(r.ean) : '';
  const images = r.scan ? scanImages(r) : null;
  const editedBy = r.scan && r.editedBy != null ? (names?.get(String(r.editedBy)) ?? String(r.editedBy)) : r.editedBy;
  const edited = !!(r.scan && iso(r.editedAt));
  const ref = images ? images[0]?.url : r.img;
  return withOutsideEdit({
    id: r._id,
    // Capture id (env_id) of the shown scan; id = request_id for new scans.
    envId: r.env ?? r._id,
    recaptured: !!r.recaptured,
    productName: ean ? `EAN ${ean}` : 'No EAN',
    ean,
    fileName: fileOf(ref),
    imageRef: ref || '',
    metadata: metaOf(r),
    status: r.status,
    version: r.scan ? (edited ? 2 : 1) : Number(r.version) || 1,
    createdAt: ts,
    updatedAt: iso(r.editedAt)?.toISOString() ?? ts,
    updatedBy: editedBy ?? undefined,
    // Scan with SDK edit + dashboard edit → show both steps: model → SDK → dashboard (current).
    history:
      r.scan && r.sdkEdited && r.dashEdited
        ? [
            { version: 0, metadata: metaOf({ mrp: r.pMrp, mfg: r.pMfg, exp: r.pExp, batch: r.pBatch }), editedBy: 'system', editedAt: ts },
            { version: 1, metadata: metaOf({ mrp: r.sMrp, mfg: r.sMfg, exp: r.sExp, batch: r.sBatch }), editedBy: STORE_USER, editedAt: ts },
          ]
        : Array.isArray(r.history) ? r.history : [],
    // Split team owner (name); old / unassigned captures → null.
    assignedTo: r.assignee != null ? (names?.get(String(r.assignee)) ?? String(r.assignee)) : null,
    // New scans only: every best photo + fields it shows; noResult = no session_results yet (not editable).
    ...(images ? { images, noResult: !!r.noResult } : {}),
    // Frames folder (signed + listed only on the detail route).
    ...(r.scan && streamUrl(r.streamUrl) ? { streamRef: streamUrl(r.streamUrl) } : {}),
    // Model = what our model read (predicted), before any edit.
    ...(r.scan && !r.noResult ? { modelData: metaOf({ mrp: r.pMrp, mfg: r.pMfg, exp: r.pExp, batch: r.pBatch }) } : {}),
    approval: (() => {
      const a = r.approvalRaw;
      if (!a?.at || !(r.metaStatus || r.grnStatus || r.typedStatus)) return null;
      return {
        source: a.source,
        by: a.by != null ? (names?.get(String(a.by)) ?? String(a.by)) : null,
        at: iso(a.at)?.toISOString() ?? null,
        model: a.model ?? null,
        grn: a.grn ?? null,
        // Values changed after approval (SDK / another edit) → needs a new approval.
        stale: !!a.final && diffFields(a.final, metaOf(r)).length > 0,
      };
    })(),
    // Image marked invalid (reason optional); null = fine.
    invalid: r.invalid
      ? {
          reason: r.invalidReason ?? null,
          by: r.invalidBy != null ? (names?.get(String(r.invalidBy)) ?? String(r.invalidBy)) : null,
          at: iso(r.invalidAt)?.toISOString() ?? null,
        }
      : null,
    grnEdited: !!r.grnEdited,
    sdkEdited: !!r.sdkEdited,
    // Someone worked on it (same rule as splitFacts() done).
    checked: !!(r.approved || r.invalid || r.dashEdited || r.editedBy != null),
    // Approved side (session_results.metadata_status / grn_status). Values changed since → not approved.
    ...(() => {
      const stale = !!r.approvalRaw?.final && diffFields(r.approvalRaw.final, metaOf(r)).length > 0;
      return { metadataStatus: !!r.metaStatus && !stale, grnStatus: !!r.grnStatus && !stale };
    })(),
    grnData: (() => {
      const g = r.grnRaw;
      if (!g || !g.submitted_data) return null;
      return {
        batch: g.submitted_data.batch ?? null,
        mfd:   g.submitted_data.mfd   ?? null,
        exp:   g.submitted_data.exp   ?? null,
        mrp:   g.submitted_data.mrp   ?? null,
        batchChanged: !!g.batch_changed,
        mfdChanged:   !!g.mfd_changed,
        expChanged:   !!g.exp_changed,
        mrpChanged:   !!g.mrp_changed,
      };
    })(),
  }, r);
}

/** Rows → DTOs (resolves scan editor ids to names only when needed). */
async function toDtos(rows) {
  const names = rows.some((r) => (r.scan && r.editedBy != null) || r.assignee != null || r.approvalRaw || r.invalid) ? await userNames() : null;
  return rows.map((r) => toDto(r, names));
}

/** Raw row by row key (request_id, or env_id of an old capture). null = not found. */
async function getRaw(key) {
  const [row] = await col(SCANS)
    .aggregate([{ $match: PD ? { env_id: key } : { $or: [{ request_id: key }, { env_id: key }] } }, ...rowStages(), { $match: { _id: key } }])
    .toArray();
  return row ?? null;
}

/**
 * For the split team (repos/split.js): row key → { sdk, done }. sdk = same rule as the "SDK edited" filter.
 * done = someone already worked on it (approved, marked invalid or edited in the dashboard).
 */
export async function splitFacts(keys) {
  const out = new Map();
  for (let i = 0; i < keys.length; i += 500) {
    const part = keys.slice(i, i + 500);
    const rows = await col(SCANS)
      .aggregate(
        [
          { $match: PD ? { env_id: { $in: part } } : { $or: [{ request_id: { $in: part } }, { env_id: { $in: part }, request_id: { $in: [null, ''] } }] } },
          ...rowStages(),
          { $project: { sdkEdited: 1, approved: 1, invalid: 1, dashEdited: 1, editedBy: 1 } },
        ],
        { allowDiskUse: true },
      )
      .toArray();
    for (const r of rows) out.set(String(r._id), { sdk: !!r.sdkEdited, done: !!(r.approved || r.invalid || r.dashEdited || r.editedBy != null) });
  }
  return out;
}

async function getRow(key) {
  const row = await getRaw(key);
  return row ? (await toDtos([row]))[0] : null;
}

/** Row the user may open (404 otherwise). */
async function accessibleRaw(userId, key) {
  const t0 = Date.now();
  const raw = await getRaw(key);
  const t1 = Date.now();
  if (!raw) throw new HttpError(404, 'Document not found');
  await assertCanAccess(userId, raw.env);
  console.log(`[repo] open ${key}: row lookup ${t1 - t0}ms, access check ${Date.now() - t1}ms`);
  // Split team member: request owned by someone else → hidden.
  if (raw.assignee != null && String(raw.assignee) !== String(userId) && (await scope(userId)).member) {
    throw new HttpError(404, 'Document not found');
  }
  return raw;
}

/** Edited captures only (dashboard history or outside edit) in scope + capture range + search → DTOs. */
async function editedRows({ from, to, client, q }, user) {
  const envIds = await scopedEnvIds(user.id, { client });
  if (!envIds.length) return [];
  const rows = await col(SCANS)
    .aggregate([...rowStages(envIds, { from, to }), ...searchStage(q)], { allowDiskUse: true })
    .toArray();
  return (await toDtos(rows)).filter((d) => d.history.length);
}

/** metadata doc → live event fields. */
const liveDoc = (d) => ({
  id: String(d._id),
  env: d.env_id ?? null,
  // Row key in lists: request_id, else env_id.
  key: rowKeyOf(d),
  ts: (iso(d.timestamp) ?? iso(d.started_at) ?? (d._id instanceof ObjectId ? d._id.getTimestamp() : new Date())).toISOString(),
  ean: d.ean != null ? String(d.ean) : '',
  batch: d.batch_no != null ? String(d.batch_no) : '',
  // New scans are complete when written (may have no photo) → announce right away.
  hasImage: !!d.img_url || !!d.started_at,
});
const LIVE_PROJECTION = PD ? { env_id: 1, created_at: 1, ean: 1 } : { env_id: 1, request_id: 1, timestamp: 1, started_at: 1, img_url: 1, ean: 1, batch_no: 1 };

/** Row key of a doc in JS (same rule as ROW_KEY). */
const rowKeyOf = (d) => (!PD && d.request_id != null && d.request_id !== '' ? String(d.request_id) : (d.env_id ?? null));

// ── New-scan edits (session_results) ─────────────────────────────────────
const SCAN_KEY = { batch: 'batch', mrp: 'mrp', mfd: 'mfd', expiry: 'exp' };
const DMY_SEP = /\d([-/.])\d/;

/** ISO "2026-07-01" → "01-07-2026" (separator copied from the scan's own dates). */
const dmyText = (isoDay, sep) => isoDay.split('-').reverse().join(sep);

/** MRP number → text with at least as many decimals as the scan's own value ("105.0", "625.00"). */
const mrpText = (n, sample) => {
  const want = String(sample ?? '').match(/\.(\d+)$/)?.[1].length ?? 2;
  const need = String(n).split('.')[1]?.length ?? 0;
  return n.toFixed(Math.max(want, need));
};

/**
 * Dashboard edit of a new scan → session_results only (metadata untouched).
 * Fields changed vs what is shown now go into dashboard_edited_values in the scan's own text style.
 * edited_values stays SDK-only (never written here). Shown = predicted + SDK edits + dashboard edits (dashboard wins).
 * edited = true, edited_by = user id, updated_at = now.
 */
async function updateScan(id, latest, cur, metadata, user) {
  const sr = flat(await col(RESULTS).findOne(resultOf(latest._id)));
  if (!sr) throw new HttpError(409, "No result saved for this scan yet — it can't be edited");
  const pred = sr.predicted ?? {};
  const shown = { ...pred, ...(sr.edited_values ?? {}), ...(sr.dashboard_edited_values ?? {}) };
  const sample = [pred.mfd, pred.exp, shown.mfd, shown.exp].map((v) => String(v ?? '')).find((v) => DMY_SEP.test(v)) ?? '';
  const sep = sample.match(DMY_SEP)?.[1] ?? '-';
  const text = {
    // Cleared field (not on photo) → "N/A", same as the scan engine writes.
    batch: metadata.batchNumber || 'N/A',
    mrp: metadata.mrp == null ? 'N/A' : mrpText(metadata.mrp, pred.mrp ?? shown.mrp),
    mfd: metadata.mfgDate ? dmyText(metadata.mfgDate, sep) : 'N/A',
    exp: metadata.expiryDate ? dmyText(metadata.expiryDate, sep) : 'N/A',
  };
  const changed = diffFields(cur.metadata, metadata);
  if (!changed.length) return cur;
  const dashValues = { ...(sr.dashboard_edited_values ?? {}) };
  for (const k of changed) dashValues[SCAN_KEY[k]] = text[SCAN_KEY[k]];
  const res = await col(RESULTS).updateOne(
    // optimistic lock
    PD ? { _id: sr._id, ...dashed({ edited_at: sr.edited_at ?? null }) } : { _id: sr._id, updated_at: sr.updated_at ?? null },
    {
      $set: PD
        ? dashed({ dashboard_edited_values: dashValues, edited_by: user.id, edited_at: new Date() })
        : { dashboard_edited_values: dashValues, edited: true, edited_by: user.id, updated_at: new Date() },
    },
  );
  if (!res.matchedCount) throw new HttpError(409, 'Capture changed meanwhile — reload and retry');
  return getRow(id);
}

/** Scan shown on a row (same pick as rowStages: retake first, then latest). null = old capture. */
const scanOf = (raw) => (raw.scanId ? { _id: raw.scanId } : null);

/**
 * Approval of a new scan → session_results.approval:
 * source (model | grn | edited), who, when, final values, and per field whether Model / GRN were right.
 */
function approvalDoc(row, source, byId, grnRaw, firstAt) {
  const grnVals = grnMeta(grnRaw);
  const now = new Date();
  return {
    source,
    by: byId,
    at: now,
    // First approval time: keeps a capture's place in the accuracy 200-groups when re-approved.
    first_at: firstAt ?? now,
    final: row.metadata,
    model: marks(row.metadata, row.modelData),
    grn: grnVals ? marks(row.metadata, grnVals) : null,
  };
}

/** Which side was approved → session_results.metadata_status / grn_status. auto = both (values = GRN). */
const STATUS_OF = {
  metadata: { metadata_status: true, grn_status: false, typed_status: false },
  grn: { metadata_status: false, grn_status: true, typed_status: false },
  auto: { metadata_status: true, grn_status: true, typed_status: false },
};
const INVALID_MSG = 'Marked as invalid data — undo that first';
const NOT_APPROVED = { metadata_status: false, grn_status: false, typed_status: false };

/**
 * Approval of a new scan → session_results: metadata_status / grn_status + approval
 * (source metadata | grn | auto, who (null = automatic), when, final values, per field whether Model / GRN were right).
 */
async function writeApproval(scan, row, source, user, grnRaw) {
  const prev = flat(await col(RESULTS).findOne(resultOf(scan._id), { projection: { [dash('approval.first_at')]: 1 } }));
  await col(RESULTS).updateOne(
    resultOf(scan._id),
    { $set: dashed({ ...STATUS_OF[source], approval: approvalDoc(row, source, user?.id ?? null, grnRaw, prev?.approval?.first_at) }) },
  );
  scheduleAccuracy(row.envId);
  return getRow(row.id);
}

/**
 * Annotator submitted all 4 boxes → typed values are final (human check), approved right away.
 * source typed, by = annotator. metadata_status / grn_status = typed values equal that side on all fields
 * (metadata = values shown before the edit: model + SDK edits). typed_status = true either way.
 */
async function writeTyped(scan, row, before, user, grnRaw) {
  const prev = flat(await col(RESULTS).findOne(resultOf(scan._id), { projection: { [dash('approval.first_at')]: 1 } }));
  const status = {
    metadata_status: APPROVE_FIELDS.every((k) => sameVal(k, row.metadata[k], before[k])),
    grn_status: sameAsGrn(row.metadata, grnMeta(grnRaw)),
    typed_status: true,
  };
  await col(RESULTS).updateOne(
    resultOf(scan._id),
    { $set: dashed({ ...status, approval: approvalDoc(row, 'typed', user.id, grnRaw, prev?.approval?.first_at) }) },
  );
  scheduleAccuracy(row.envId);
  return getRow(row.id);
}

/** Values changed after approval → not approved any more (both statuses false, approval removed). */
async function clearApproval(scan, envId) {
  const res = await col(RESULTS).updateOne(
    { ...resultOf(scan._id), $or: [{ metadata_status: true }, { grn_status: true }, { typed_status: true }, { approval: { $exists: true } }].map(dashed) },
    { $set: dashed(NOT_APPROVED), $unset: dashed({ approval: '' }) },
  );
  if (res.modifiedCount) scheduleAccuracy(envId);
}

/** Same value? Blank + blank = same. MRP ±0.01, batch ignores spaces / case. */
const sameVal = (k, a, b) => {
  if (blankVal(a) || blankVal(b)) return blankVal(a) && blankVal(b);
  if (k === 'mrp') return Math.abs(Number(a) - Number(b)) < 0.01;
  if (k === 'batchNumber') return normBatch(a) === normBatch(b);
  return a === b;
};

/** Shown values = GRN values on all 4 fields → auto approve. */
const sameAsGrn = (metadata, grnVals) => !!grnVals && APPROVE_FIELDS.every((k) => sameVal(k, metadata[k], grnVals[k]));

/** GRN on top of current values: GRN blanks keep the current value. */
const withGrn = (metadata, grnVals) =>
  Object.fromEntries(APPROVE_FIELDS.map((k) => [k, blankVal(grnVals[k]) ? metadata[k] : grnVals[k]]));

// ── Accuracy (approved GRN-edited captures) ─────────────────────────────
/** Approved now: not invalid, a status is true and values did not change since (SDK edit → not approved). */
const isApprovedRow = (r) =>
  !r.invalid && (r.metaStatus || r.grnStatus || r.typedStatus) && !!r.approvalRaw?.final && !diffFields(r.approvalRaw.final, metaOf(r)).length;

/** Raw row → lib/accuracy item. */
function accuracyItem(r, client, names) {
  const a = r.approvalRaw;
  return {
    id: r._id,
    ean: r.ean != null ? String(r.ean) : '',
    client,
    at: iso(a.at)?.toISOString() ?? null,
    firstAt: iso(a.first_at ?? a.at)?.toISOString() ?? null,
    by: a.by != null ? (names?.get(String(a.by)) ?? String(a.by)) : 'Auto',
    truth: a.final,
    model: metaOf({ mrp: r.pMrp, mfg: r.pMfg, exp: r.pExp, batch: r.pBatch }),
    grn: grnMeta(r.grnRaw),
    changed: r.grnRaw
      ? {
          batchChanged: !!r.grnRaw.batch_changed,
          mfdChanged: !!r.grnRaw.mfd_changed,
          expChanged: !!r.grnRaw.exp_changed,
          mrpChanged: !!r.grnRaw.mrp_changed,
        }
      : null,
  };
}

/**
 * `accuracy` collection: per client, every 200 approved GRN-edited captures (in first-approval order) = 1 doc
 * { client, seq, size, complete, first_approved_at, last_approved_at, captures, groups, wins, updated_at }.
 * Last doc of a client holds the rest (< 200, complete false) and fills up. Rebuilt per client after changes
 * (approve / edit / GRN upload), so a changed capture updates its group. Summary only: rebuildable any time.
 */
const ACC_CHUNK = 200;
const ACC_DEBOUNCE_MS = 10_000;
const accTimers = new Map(); // client → timeout
let accIndexReady = false;

async function rebuildAccuracy(client) {
  if (!accIndexReady) {
    await col(summaryName('accuracy')).createIndex({ client: 1, seq: 1 }, { unique: true });
    accIndexReady = true;
  }
  const envs = (await scanEnvs()).filter((x) => x.client === client).map((x) => x.env);
  // Whole history in 30-day windows (one query times out); only GRN-edited scans kept per window.
  const rows = envs.length ? await rowsFor(envs, {}, [{ $match: { scan: true, noResult: false, grnEdited: true } }]) : [];
  const items = rows
    .filter((r) => r.scan && !r.noResult && r.grnEdited && isApprovedRow(r))
    .map((r) => accuracyItem(r, client, null))
    .sort((a, b) => String(a.firstAt).localeCompare(String(b.firstAt)) || String(a.id).localeCompare(String(b.id)));
  const now = new Date();
  const ops = [];
  for (let i = 0, seq = 1; i < items.length; i += ACC_CHUNK, seq += 1) {
    const part = items.slice(i, i + ACC_CHUNK);
    const rep = computeAccuracy(part);
    const keep = ['ALL', 'EDITED', 'NOT_EDITED'];
    ops.push({
      replaceOne: {
        filter: { client, seq },
        replacement: {
          client,
          seq,
          size: part.length,
          complete: part.length === ACC_CHUNK,
          first_approved_at: new Date(part[0].firstAt),
          last_approved_at: new Date(part[part.length - 1].firstAt),
          captures: part.map((x) => x.id),
          groups: Object.fromEntries(keep.filter((k) => rep.groups[k]).map((k) => [k, rep.groups[k]])),
          wins: rep.wins,
          updated_at: now,
        },
        upsert: true,
      },
    });
  }
  if (ops.length) await col(summaryName('accuracy')).bulkWrite(ops, { ordered: false });
  await col(summaryName('accuracy')).deleteMany({ client, seq: { $gt: ops.length } });
  return { client, groups: ops.length, captures: items.length };
}

/** Rebuild that capture's client's accuracy docs a little later (many clicks / one upload → one rebuild). */
function scheduleAccuracy(envIdOrClient, { isClient = false } = {}) {
  clearResults();
  // Paused with the other heavy extras: reads the client's whole history after every approve. Page uses accuracy_daily.
  if (!env.EXTRAS_ON) return;
  const run = async () => {
    const client = isClient ? envIdOrClient : (await scanEnvs()).find((x) => x.env === envIdOrClient)?.client;
    if (client == null) return;
    clearTimeout(accTimers.get(client));
    accTimers.set(
      client,
      setTimeout(() => {
        accTimers.delete(client);
        rebuildAccuracy(client).catch((e) => console.error('[accuracy] rebuild failed', client, e.message));
      }, ACC_DEBOUNCE_MS),
    );
  };
  run().catch((e) => console.error('[accuracy] schedule failed', e.message));
}

/**
 * Auto approve after a GRN upload (or backfill): shown values = GRN on all 4 fields → both statuses (source auto).
 * Typed readings stay approved; their GRN match (grn_status + approval.grn) is re-checked against the new GRN.
 * Other person approvals stay as they are. An earlier auto approval that no longer matches is removed.
 * → { autoApproved, cleared, retyped }
 */
async function autoApproveEnvs(envIds, { dry = false } = {}) {
  if (!envIds.length) return { autoApproved: 0, cleared: 0, retyped: 0 };
  const rows = await rowsFor(envIds, {}, [{ $match: { scan: true, noResult: false } }]);
  const ops = [];
  const touched = new Set();
  let autoApproved = 0;
  let cleared = 0;
  let retyped = 0; // typed readings re-checked against new GRN
  for (const r of rows) {
    if (!r.scan || r.noResult || !r.scanId || r.invalid) continue; // invalid image → never approved
    const metadata = metaOf(r);
    const g = grnMeta(r.grnRaw);
    const src = r.approvalRaw?.source;
    const approvedNow = isApprovedRow(r);
    // Typed reading (person) → keep it, but re-check it against the new GRN: grn_status + per-field GRN marks.
    if (approvedNow && src === 'typed') {
      const grnStatus = sameAsGrn(metadata, g);
      const grnMarks = g ? marks(r.approvalRaw.final, g) : null;
      if (grnStatus === !!r.grnStatus && JSON.stringify(grnMarks) === JSON.stringify(r.approvalRaw.grn ?? null)) continue;
      ops.push({
        updateOne: { filter: resultOf(r.scanId), update: { $set: dashed({ grn_status: grnStatus, 'approval.grn': grnMarks }) } },
      });
      retyped += 1;
      touched.add(r.env);
      continue;
    }
    if (approvedNow && src !== 'auto') continue; // person approved → keep
    if (sameAsGrn(metadata, g)) {
      if (approvedNow) continue; // already auto approved with these values
      const row = { metadata, modelData: metaOf({ mrp: r.pMrp, mfg: r.pMfg, exp: r.pExp, batch: r.pBatch }) };
      ops.push({
        updateOne: {
          filter: { ...resultOf(r.scanId), ...dashed({ is_invalid: { $ne: true } }) }, // marked invalid meanwhile → skip
          update: { $set: dashed({ ...STATUS_OF.auto, approval: approvalDoc(row, 'auto', null, r.grnRaw, r.approvalRaw?.first_at) }) },
        },
      });
      autoApproved += 1;
      touched.add(r.env);
    } else if (src === 'auto' || r.metaStatus || r.grnStatus || r.typedStatus) {
      ops.push({
        updateOne: {
          filter: resultOf(r.scanId),
          update: { $set: dashed(NOT_APPROVED), $unset: dashed({ approval: '' }) },
        },
      });
      cleared += 1;
      touched.add(r.env);
    }
  }
  if (dry) return { autoApproved, cleared, retyped, dry: true };
  for (let i = 0; i < ops.length; i += 500) await col(RESULTS).bulkWrite(ops.slice(i, i + 500), { ordered: false });
  if (touched.size) {
    const clientOf = new Map((await scanEnvs()).map((x) => [x.env, x.client]));
    for (const c of new Set([...touched].map((e) => clientOf.get(e)).filter((c) => c != null))) scheduleAccuracy(c, { isClient: true });
  }
  return { autoApproved, cleared, retyped };
}

// ── "All dates" in 30-day pieces ──────────────────────────────────────────
/**
 * One query over the whole history times out on Cosmos (120 s) and loads every row. Accuracy rebuild, GRN auto approve
 * and Accuracy "all dates" instead run it one 30-day window at a time, keeping only the rows they need.
 */
let firstDayCache = null;
/** First capture day (IST) in the DB. Cached 1 h. */
async function firstDay() {
  if (firstDayCache && Date.now() - firstDayCache.at < 3600_000) return firstDayCache.day;
  const [[a], [b]] = PD ? [[], await col(SCANS).find({}, { projection: { created_at: 1 } }).sort({ created_at: 1 }).limit(1).map(flat).toArray()] : await Promise.all([
    col(SCANS).find({ timestamp: { $type: 'date' } }, { projection: { timestamp: 1 } }).sort({ timestamp: 1 }).limit(1).toArray(),
    col(SCANS).find({ started_at: { $type: 'date' } }, { projection: { started_at: 1 } }).sort({ started_at: 1 }).limit(1).toArray(),
  ]);
  const t = Math.min(a?.timestamp?.getTime() ?? Infinity, b?.started_at?.getTime() ?? Infinity);
  const day = istDay(Number.isFinite(t) ? new Date(t) : new Date());
  firstDayCache = { at: Date.now(), day };
  return day;
}

const CHUNK_DAYS = 30;
/** [{ from, to }] 30-day windows from the first capture day to today, newest first. */
async function dayChunks() {
  const days = dayList(await firstDay(), istDay(new Date()));
  const out = [];
  for (let i = 0; i < days.length; i += CHUNK_DAYS) out.push({ from: days[i], to: days[Math.min(i + CHUNK_DAYS, days.length) - 1] });
  return out.reverse();
}

/**
 * Rows over a date range. No range ("all dates") → one window at a time. `tail` runs after rowStages in each
 * window and must keep _id + ts (no grouping). A request seen in two windows (retakes across an edge) → newest kept.
 */
async function rowsFor(envIds, { from, to } = {}, tail = []) {
  if (from) return col(SCANS).aggregate([...rowStages(envIds, { from, to }), ...tail], { allowDiskUse: true }).toArray();
  const seen = new Map();
  for (const range of await dayChunks()) {
    const rows = await col(SCANS).aggregate([...rowStages(envIds, range), ...tail], { allowDiskUse: true }).toArray();
    for (const r of rows) {
      const k = String(r._id);
      const prev = seen.get(k);
      if (!prev || (r.ts ?? 0) > (prev.ts ?? 0)) seen.set(k, r);
    }
  }
  return [...seen.values()];
}

/**
 * Indexes the dashboard queries lean on (date pre-filter, row lookups, scan join).
 * Safe to run every start: existing ones are a no-op. One failing (e.g. Cosmos limits) doesn't stop the rest.
 */
const INDEXES = [
  ['metadata', { timestamp: -1 }],
  ['metadata', { started_at: -1 }],
  ['metadata', { env_id: 1 }],
  ['metadata', { request_id: 1 }],
  ['metadata', { assigned_day: 1 }],
  // session_results.metadata_id: already there as a UNIQUE index (made by the pipeline) → not asked again.
  ['environment', { env_id: 1 }],
  ['environment', { client_name: 1 }],
  ['stats_daily', { day: 1 }],
  ['accuracy_daily', { day: 1 }],
  ['metadata', { assigned_at: 1 }],
  // neo_QA mobile app product data (qcrApp.products): store + capture day, optionally user.
  ['session_results', { store_id: 1, created_at: -1 }],
  // Azorte store report pages (qcrReport.products): sort created_at desc, _id desc with no in-memory sort.
  ['session_results', { store_id: 1, created_at: -1, _id: -1 }],
];
async function ensureIndexes() {
  const mine = PD
    ? [
        [SCANS, { created_at: -1 }],
        [SCANS, { env_id: 1, created_at: -1 }],
        [SCANS, { request_id: 1 }],
        [SCANS, dashed({ assigned_to: 1 })],
        [SCANS, dashed({ assigned_day: 1 })],
        [DAILY, { day: 1 }],
        [ACC_DAILY, { day: 1 }],
      ]
    : INDEXES;
  for (const [name, keys] of mine) {
    try {
      await col(name).createIndex(keys);
    } catch (e) {
      console.warn(`[repo] index ${name} ${JSON.stringify(keys)} skipped: ${e.message}`);
    }
  }
  console.log('[repo] indexes checked');
}

/** Newest capture time in scope. Looks at the last 7 days first (index), whole history only if empty. */
async function latestTsOf(envIds) {
  for (const head of [[recentMatch(7)], []]) {
    const [r] = await col(SCANS)
      .aggregate([...head, ...tsStages(envIds), { $sort: { ts: -1 } }, { $limit: 1 }], { allowDiskUse: true })
      .toArray();
    if (r?.ts) return r.ts;
  }
  return null;
}

/**
 * Heavy page results (stats, accuracy) cached per user + filters for 1 min, so repeat opens / the trend chart
 * don't re-run the big aggregation. Any save / approve / GRN upload here clears it right away;
 * outside changes (SDK, new captures) show within a minute.
 */
const RESULT_TTL_MS = 60_000;
const resultCache = new Map(); // key → { at, value: Promise }
const clearResults = () => resultCache.clear();
const RESULT_MAX = 30;
async function memo(name, user, args, fn) {
  // CSV detail rows are big (~25 MB heap each) and fetched once → never kept.
  if (args?.detail) return fn();
  // NHQ users all see everything → one shared answer for all of them (others: per user, own scope).
  const who = (await scope(user.id)).superAdmin ? 'nhq' : user.id;
  const now = Date.now();
  // Expired results were kept until 100 piled up → drop them on every call so memory goes back down.
  for (const [k, v] of resultCache) if (now - v.at >= RESULT_TTL_MS) resultCache.delete(k);
  const key = `${name}|${who}|${JSON.stringify(args)}`;
  const hit = resultCache.get(key);
  if (hit) return hit.value;
  const value = fn();
  resultCache.set(key, { at: now, value });
  value.catch(() => resultCache.delete(key));
  while (resultCache.size > RESULT_MAX) resultCache.delete(resultCache.keys().next().value);
  return value;
}

/** CSV exports load every row of the range → at most 2 at a time, the rest wait their turn. */
const EXPORT_SLOTS = 2;
let exportsRunning = 0;
const exportWaiters = [];
async function exportSlot(fn) {
  if (exportsRunning >= EXPORT_SLOTS) await new Promise((resolve) => exportWaiters.push(resolve));
  exportsRunning += 1;
  try {
    return await fn();
  } finally {
    exportsRunning -= 1;
    exportWaiters.shift()?.();
  }
}

// ── Daily stats summary ───────────────────────────────────────────────────
/**
 * Edit stats saved per (IST capture day, client) in `stats_daily`, so a range (e.g. the 30-day trend chart)
 * adds up small saved docs instead of re-reading every capture.
 *   - Today: never saved, always counted live.
 *   - Past days: built on first ask. Rebuilt when older than 10 min (last 3 days) / 24 h (older days),
 *     or right away after a dashboard edit / approve on that day. GRN upload → all days rebuilt on next ask.
 *   - Every number in a stats result is a plain sum over days and clients → merging is exact.
 * Not used for: CSV detail rows, "all dates", split team members (own scope) → those stay live.
 */
const DAILY = summaryName('stats_daily');
const DAILY_VER = 1; // bump when computeEditStats output changes → old docs rebuilt
const DAY_MS = 24 * 60 * 60 * 1000;
const BUILT = '__built__'; // marker doc per day: { _id: `${day}|__built__`, built_at }

const zeroCounts = () => ({ batch: 0, mrp: 0, mfd: 0, expiry: 0, any: 0 });
const addCounts = (a, b) => {
  for (const k of Object.keys(a)) a[k] += b?.[k] ?? 0;
};

/** Sum stats results (computeEditStats shape, no detail rows) into one. */
function mergeStats(list) {
  const out = { total: 0, invalid: 0, sdkAll: 0, changed: zeroCounts(), bySource: { dashboard: zeroCounts(), sdk: zeroCounts() }, byDay: [], annotators: [] };
  const days = new Map();
  const people = new Map();
  for (const s of list) {
    out.total += s.total;
    out.invalid += s.invalid ?? 0;
    out.sdkAll += s.sdkAll ?? 0;
    addCounts(out.changed, s.changed);
    addCounts(out.bySource.dashboard, s.bySource?.dashboard);
    addCounts(out.bySource.sdk, s.bySource?.sdk);
    for (const d of s.byDay ?? []) {
      const cur = days.get(d.date) ?? { date: d.date, total: 0, changed: zeroCounts(), bySource: { dashboard: zeroCounts(), sdk: zeroCounts() } };
      cur.total += d.total;
      addCounts(cur.changed, d.changed);
      addCounts(cur.bySource.dashboard, d.bySource?.dashboard);
      addCounts(cur.bySource.sdk, d.bySource?.sdk);
      days.set(d.date, cur);
    }
    for (const a of s.annotators ?? []) {
      const cur = people.get(a.name) ?? { name: a.name, images: 0, saves: 0, changed: zeroCounts() };
      cur.images += a.images;
      cur.saves += a.saves;
      addCounts(cur.changed, a.changed);
      people.set(a.name, cur);
    }
  }
  out.byDay = [...days.values()].filter((d) => d.total > 0).sort((a, b) => a.date.localeCompare(b.date));
  out.annotators = [...people.values()].sort((a, b) => b.images - a.images || a.name.localeCompare(b.name));
  return out;
}

/** Every capture → client key (same sources as the NHQ scope: environment + new scans; scans win). */
async function envClientMap() {
  const [raw, scans] = await Promise.all([envRows(), scanEnvs()]);
  const m = new Map();
  for (const r of raw) if (r.env_id) m.set(r.env_id, clientKey(r.client_name));
  for (const r of scans) m.set(r.env, r.client);
  return m;
}

/**
 * A row belongs to the day of its newest capture. Reused request ids (junk) can have newer docs on a later
 * day → that row is counted there, not here (else it'd be counted on every day it touched).
 */
async function keepOwnDay(rows, day) {
  const end = istWindow(day, day).end;
  const keys = rows.map((r) => r._id);
  const later = new Set();
  for (let i = 0; i < keys.length; i += 1000) {
    const part = keys.slice(i, i + 1000);
    const docs = await col(SCANS)
      .find(
        PD ? { env_id: { $in: part }, created_at: { $gt: end } } : {
          $and: [
            { $or: [{ request_id: { $in: part } }, { env_id: { $in: part } }] },
            { $or: [{ timestamp: { $gt: end } }, { started_at: { $gt: end } }] },
          ],
        },
        { projection: { _id: 0, request_id: 1, env_id: 1 } },
      )
      .toArray();
    for (const d of docs) later.add(rowKeyOf(d));
  }
  return rows.filter((r) => !later.has(r._id));
}

/** Count one past day for every client and save it. */
const building = new Map(); // day → Promise
function buildDay(day) {
  if (building.has(day)) return building.get(day);
  const job = (async () => {
    const [rows, clientOf] = await Promise.all([
      col(SCANS).aggregate(rowStages(undefined, { from: day, to: day }), { allowDiskUse: true }).toArray(),
      envClientMap(),
    ]);
    const kept = await keepOwnDay(rows, day);
    rows.length = 0;
    rows.push(...kept);
    const dtos = await toDtos(rows);
    const byClient = new Map();
    rows.forEach((r, i) => {
      const c = clientOf.get(r.env);
      if (c === undefined) return; // capture outside every scope (no environment / scan) → not in any list either
      (byClient.get(c) ?? byClient.set(c, []).get(c)).push(dtos[i]);
    });
    const now = new Date();
    const docs = [...byClient].map(([client, list]) => {
      const { total, invalid, sdkAll, changed, bySource, byDay, annotators } = computeEditStats(list);
      return { _id: `${day}|${client}`, day, client, v: DAILY_VER, total, invalid, sdkAll, changed, bySource, byDay, annotators, built_at: now };
    });
    await col(DAILY).deleteMany({ day });
    try {
      await col(DAILY).insertMany([...docs, { _id: `${day}|${BUILT}`, day, client: BUILT, v: DAILY_VER, sdk_all: true, built_at: now }], { ordered: false });
    } catch (e) {
      if (e.code !== 11000) throw e; // another server built the same day at once → theirs is as good
    }
  })().finally(() => building.delete(day));
  building.set(day, job);
  return job;
}

/** Build days one at a time (keeps the DB calm). Errors logged, never thrown. */
let queue = Promise.resolve();
function buildDays(days, kind = 'stats') {
  const acc = kind === 'acc';
  queue = queue.then(async () => {
    for (const d of days) {
      try {
        // may be built already by an earlier queued batch
        if (acc) {
          if ((await staleDays([d], ACC_DAILY, ACC_DAILY_VER)).length) await buildAccDay(d);
        } else if ((await staleDays([d])).length) await buildDay(d);
      } catch (e) {
        console.warn(`[${acc ? 'accuracy' : 'stats'}] build ${d} failed: ${e.message}`);
      }
    }
  });
  return queue;
}

/** Keep the last 30 days ready: on start (after 1 min) and every 10 min, rebuild only what's missing / old. */
const WARM_DAYS = 30;
function warmDaily() {
  const run = async () => {
    try {
      const today = istDay(new Date());
      // Whole history (so "all dates" adds up saved days). Old days rebuild rarely (staleDays) → cheap after the first run.
      const days = dayList(await firstDay(), today).filter((d) => d < today);
      await buildDays(await staleDays(days));
      await buildDays(await staleDays(days, ACC_DAILY, ACC_DAILY_VER), 'acc');
    } catch (e) {
      console.warn(`[stats] warm failed: ${e.message}`);
    }
  };
  setTimeout(run, 60_000).unref();
  setInterval(run, 10 * 60_000).unref();
}

/**
 * stats_daily days saved before sdkAll existed count as not built. Flag instead of a DAILY_VER bump: an older
 * server on the same DB would reject a new version and both would keep rebuilding each other's days.
 */
const builtOk = (name) => (name === DAILY ? { sdk_all: true } : {});

/** Days never built (or built by an older version) → can't answer from saved data. */
async function missingDays(days, name = DAILY, ver = DAILY_VER) {
  const marks = await col(name).find({ _id: { $in: days.map((d) => `${d}|${BUILT}`) }, ...builtOk(name) }, { projection: { v: 1, day: 1 } }).toArray();
  const ok = new Set(marks.filter((m) => m.v === ver).map((m) => m.day));
  return days.filter((d) => !ok.has(d));
}

/** Days needing a (re)build: missing, old version, or too old for how recent the day is. */
async function staleDays(days, name = DAILY, ver = DAILY_VER) {
  const marks = await col(name).find({ _id: { $in: days.map((d) => `${d}|${BUILT}`) }, ...builtOk(name) }, { projection: { v: 1, day: 1, built_at: 1 } }).toArray();
  const at = new Map(marks.filter((m) => m.v === ver).map((m) => [m.day, m.built_at.getTime()]));
  const now = Date.now();
  const recent = istDay(new Date(now - 3 * DAY_MS));
  const month = istDay(new Date(now - WARM_DAYS * DAY_MS)); // older than 30 days → weekly rebuild is enough
  return days.filter((d) => {
    const t = at.get(d);
    if (t == null) return true;
    return now - t > (d >= recent ? 10 * 60_000 : d >= month ? DAY_MS : 7 * DAY_MS);
  });
}

/** 'YYYY-MM-DD' list from..to (inclusive). */
function dayList(from, to) {
  const out = [];
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end; t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** Saved days after a write on these captures: drop their days → rebuilt on next ask. keys = request_id / env_id. */
async function dropDaysOf(keys) {
  const docs = await col(SCANS)
    .find(PD ? { env_id: { $in: keys } } : { $or: [{ request_id: { $in: keys } }, { env_id: { $in: keys } }] }, {
      projection: PD ? { created_at: 1 } : { timestamp: 1, started_at: 1 },
    })
    .map(flat)
    .toArray();
  const days = new Set();
  for (const d of docs) {
    const t = d.timestamp ?? d.started_at;
    if (t instanceof Date) days.add(istDay(t));
  }
  if (days.size) {
    const day = { $in: [...days] };
    await Promise.all([col(DAILY).deleteMany({ day }), col(ACC_DAILY).deleteMany({ day })]);
  }
}

/** Stats from saved days (+ today live). null = can't use the summary for this ask → caller counts live. */
async function statsFromDaily({ from, to, client }, user) {
  const s = await scope(user.id);
  if (s.member) return null;
  const today = istDay(new Date());
  // All dates = first capture day → today (saved days, kept ready by warmDaily).
  if (!from) [from, to] = [await firstDay(), today];
  const days = dayList(from, to ?? from);
  if (days.length > 2000) return null;
  const past = days.filter((d) => d < today);
  const [missing, stale] = await Promise.all([missingDays(past), staleDays(past)]);
  // Many days never built → answer live this time, build them in the background for next time.
  if (missing.length > 3) {
    buildDays(stale);
    return null;
  }
  for (const d of missing) await buildDay(d);
  // Built but a bit old (10 min / 24 h) → answer now with saved numbers, refresh in the background.
  const old = stale.filter((d) => !missing.includes(d));
  if (old.length) buildDays(old);

  // Clients this user may see (optionally one picked client).
  const pick = client ? (client === NONE_KEY ? '' : clientKey(client)) : null;
  const allowed = (c) => (pick != null ? c === pick : true) && (s.superAdmin || s.clientKeys?.has(c));
  const saved = past.length
    ? (await col(DAILY).find({ day: { $in: past }, client: { $ne: BUILT } }).toArray()).filter((d) => allowed(d.client))
    : [];

  const parts = [...saved];
  if (days.includes(today)) {
    const envIds = await scopedEnvIds(user.id, { client });
    if (envIds.length) {
      const rows = await col(SCANS).aggregate(rowStages(envIds, { from: today, to: today }), { allowDiskUse: true }).toArray();
      parts.push(computeEditStats(await toDtos(rows)));
    }
  }
  return mergeStats(parts);
}

// ── Daily accuracy summary ────────────────────────────────────────────────
/**
 * Accuracy saved per (IST capture day, client) in `accuracy_daily`, same rules as `stats_daily`:
 * today always live, past days built on first ask, refreshed when old, dropped on edit / approve / invalid (that day)
 * and GRN upload (all days). Each doc holds up to ACC_PART small entries (one per GRN capture), not totals:
 * the page also needs per-capture error lists and both views (GRN edited / all GRN updated), and scoring
 * saved entries in memory takes milliseconds — the slow part was reading the captures.
 * (The older `accuracy` collection = blocks of 200 in approval order, per client: can't answer a date range.)
 */
const ACC_DAILY = summaryName('accuracy_daily');
const ACC_DAILY_VER = 1; // bump when accEntry / accuracyItem shape changes → old docs rebuilt
const ACC_PART = 500;
/** Only rows the Accuracy page can use (GRN uploaded / GRN edited / auto approved new scans). */
const ACC_TAIL = [{ $match: { scan: true, noResult: false, $or: [{ grnUpdated: true }, { grnEdited: true }, { autoApproved: true }] } }];

/** Raw row → entry: flags for both views + scored item when approved (approver kept as id, named on read). */
function accEntry(r, client) {
  const ok = isApprovedRow(r);
  return { u: !!r.grnUpdated, e: !!r.grnEdited, a: !!r.autoApproved, i: !!r.invalid, ok, client, item: ok ? accuracyItem(r, client, null) : null };
}

/** Entries → Accuracy page answer. edited = GRN-edited captures only; all = every GRN-uploaded capture (auto incl.). */
function accuracyFromEntries(entries, view, names) {
  const all = view === 'all';
  const inView = entries.filter((x) => (all ? x.u : x.e));
  const pool = inView.filter((x) => !x.i); // image marked invalid → not scored
  const approved = pool.filter((x) => x.ok);
  // Auto approved, operator changed nothing → scan = GRN on all fields, nothing to score; count only.
  const autoSkipped = all ? 0 : entries.filter((x) => !x.e && x.a && x.ok).length;
  const autoIncluded = all ? approved.filter((x) => x.a).length : 0;
  const items = approved.map((x) => (x.item.by === 'Auto' ? x.item : { ...x.item, by: names?.get(String(x.item.by)) ?? String(x.item.by) }));
  return {
    ...computeAccuracy(items, { total: pool.length }),
    view: all ? 'all' : 'edited',
    autoSkipped,
    autoIncluded,
    invalidSkipped: inView.length - pool.length,
  };
}

/** Build one past day's accuracy entries for every client and save them. */
const accBuilding = new Map(); // day → Promise
function buildAccDay(day) {
  if (accBuilding.has(day)) return accBuilding.get(day);
  const job = (async () => {
    const [raw, clientOf] = await Promise.all([
      col(SCANS).aggregate([...rowStages(undefined, { from: day, to: day }), ...ACC_TAIL], { allowDiskUse: true }).toArray(),
      envClientMap(),
    ]);
    const rows = await keepOwnDay(raw, day);
    const byClient = new Map();
    for (const r of rows) {
      const c = clientOf.get(r.env);
      if (c === undefined) continue; // outside every scope
      (byClient.get(c) ?? byClient.set(c, []).get(c)).push(accEntry(r, c));
    }
    const now = new Date();
    const docs = [];
    for (const [client, list] of byClient) {
      for (let i = 0, n = 0; i < list.length; i += ACC_PART, n += 1) {
        docs.push({ _id: `${day}|${client}|${n}`, day, client, v: ACC_DAILY_VER, entries: list.slice(i, i + ACC_PART), built_at: now });
      }
    }
    await col(ACC_DAILY).deleteMany({ day });
    try {
      await col(ACC_DAILY).insertMany([...docs, { _id: `${day}|${BUILT}`, day, client: BUILT, v: ACC_DAILY_VER, built_at: now }], { ordered: false });
    } catch (e) {
      if (e.code !== 11000) throw e; // another server built the same day at once
    }
  })().finally(() => accBuilding.delete(day));
  accBuilding.set(day, job);
  return job;
}

/** Accuracy from saved days (+ today live). null = can't use the summary this time → caller counts live. */
async function accuracyFromDaily({ from, to, client, view }, user) {
  const s = await scope(user.id);
  if (s.member) return null;
  const today = istDay(new Date());
  if (!from) [from, to] = [await firstDay(), today];
  const days = dayList(from, to ?? from);
  if (days.length > 2000) return null;
  const past = days.filter((d) => d < today);
  const [missing, stale] = await Promise.all([missingDays(past, ACC_DAILY, ACC_DAILY_VER), staleDays(past, ACC_DAILY, ACC_DAILY_VER)]);
  // Many days never built → answer live this time, build them in the background for next time.
  if (missing.length > 3) {
    buildDays(stale, 'acc');
    return null;
  }
  for (const d of missing) await buildAccDay(d);
  const old = stale.filter((d) => !missing.includes(d));
  if (old.length) buildDays(old, 'acc');

  const pick = client ? (client === NONE_KEY ? '' : clientKey(client)) : null;
  const allowed = (c) => (pick != null ? c === pick : true) && (s.superAdmin || s.clientKeys?.has(c));
  const entries = [];
  if (past.length) {
    const docs = await col(ACC_DAILY).find({ day: { $in: past }, client: { $ne: BUILT } }, { projection: { client: 1, entries: 1 } }).toArray();
    for (const d of docs) if (allowed(d.client)) for (const x of d.entries ?? []) entries.push(x);
  }
  if (days.includes(today)) {
    const envIds = await scopedEnvIds(user.id, { client });
    if (envIds.length) {
      const clientOf = new Map(s.rows.map((x) => [x.env, x.client]));
      const rows = await col(SCANS)
        .aggregate([...rowStages(envIds, { from: today, to: today }), ...ACC_TAIL], { allowDiskUse: true })
        .toArray();
      for (const r of rows) entries.push(accEntry(r, clientOf.get(r.env) ?? ''));
    }
  }
  const names = entries.some((x) => x.ok && x.item.by !== 'Auto') ? await userNames() : null;
  return accuracyFromEntries(entries, view, names);
}

// ── Repo ─────────────────────────────────────────────────────────────────
// ── neo_QA mobile app product data (mongoRepo.qcrApp) ──
const blankText = (v) => {
  const s = v == null ? '' : String(v).trim();
  return ['', 'N/A', 'NA', 'NULL', 'NONE'].includes(s.toUpperCase()) ? null : s;
};
/** "DD-MM-YYYY" / "DD/MM/YYYY" / "DD.MM.YYYY" → "YYYY-MM-DD"; anything else → null. */
const dmyToIso = (v) => {
  const m = /^(\d{2})[-/.](\d{2})[-/.](\d{4})$/.exec(blankText(v) ?? '');
  if (!m) return null;
  const iso = `${m[3]}-${m[2]}-${m[1]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null; // month 13, day 00 …: no date instead of a RangeError
  return toISODate(d) === iso ? iso : null; // drops 31-02-2026 etc.
};
export function qcrAppRow(sr) {
  const v = { ...(sr.predicted ?? {}), ...(sr.edited_values ?? {}), ...(sr.dashboard_edited_values ?? {}) };
  const mrpText = blankText(v.mrp);
  const mrp = mrpText != null && Number.isFinite(Number(mrpText)) ? Number(mrpText) : null;
  const qtyNum = Math.trunc(Number(blankText(v.qty) ?? 0));
  const mfgDate = dmyToIso(v.mfd);
  const expiryDate = dmyToIso(v.exp);
  return {
    id: String(sr._id),
    ean: blankText(sr.ean) ?? '',
    mrp,
    price: mrp, // same as MRP (no separate selling price in QCR data)
    batch: blankText(v.batch),
    mfgDate,
    expiryDate,
    qty: Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : 0,
    status: getStatus(mfgDate, expiryDate), // ok | near_expiry | expired
    capturedAt: sr.created_at instanceof Date ? sr.created_at.toISOString() : null,
    userId: sr.user_id ? String(sr.user_id) : null,
  };
}

/** Rows for one store (+ user) and IST day range from `database` (a Db handle; exported so it can be checked against another DB). */
export async function qcrAppProducts(database, { storeId, userId, from, to, page, pageSize }) {
  const { start, end } = istWindow(from, to);
  const docs = await database
    .collection('session_results')
    .find(
      {
        store_id: new ObjectId(storeId),
        ...(userId ? { user_id: new ObjectId(userId) } : {}),
        created_at: { $gte: start, $lte: end },
        is_recapture: { $ne: true },
      },
      { projection: { ean: 1, predicted: 1, edited_values: 1, dashboard_edited_values: 1, created_at: 1, user_id: 1 } },
    )
    .sort({ created_at: -1, _id: -1 })
    .toArray();
  const rows = docs.map(qcrAppRow);
  const captureCount = rows.reduce((n, r) => n + (r.ean ? Math.max(r.qty, 1) : 0), 0);
  const items = rows.slice((page - 1) * pageSize, page * pageSize);
  return { items, total: rows.length, captureCount };
}

/** Backup data: request ids → latest doc of the capture they belong to (that doc is the one shown). */
async function latestByRequest(requestIds) {
  const hits = await col(SCANS).find({ request_id: { $in: requestIds.filter((x) => String(x).trim()) } }, { projection: { env_id: 1, request_id: 1 } }).toArray();
  const docs = await col(SCANS)
    .find({ env_id: { $in: [...new Set(hits.map((h) => h.env_id))] } }, { projection: { env_id: 1, created_at: 1, is_recapture: 1 } })
    .sort({ created_at: -1 })
    .map(flat)
    .toArray();
  const latest = new Map();
  for (const d of docs) if (!latest.has(d.env_id)) latest.set(d.env_id, d);
  return hits
    .map((h) => ({ ...latest.get(h.env_id), request_id: h.request_id }))
    .sort((a, b) => b.started_at - a.started_at);
}

export const mongoRepo = {
  name: 'mongo',
  async init() {
    // Some networks' DNS (home routers, mobile hotspots) refuse SRV lookups → querySrv ECONNREFUSED.
    // Override with DNS_SERVERS=8.8.8.8,1.1.1.1 in .env (unset = system DNS).
    if (process.env.DNS_SERVERS) dns.setServers(process.env.DNS_SERVERS.split(',').map((s) => s.trim()));
    client = new MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: 10_000 });
    await client.connect();
    db = client.db();
    await db.command({ ping: 1 });
    console.log(`[repo] mongo — db "${db.databaseName}"${PD ? ' — captures from backup collection prod_data' : ''}`);
    await loadSuperseded();
    ensureIndexes(); // background: never blocks startup
    warmAccess(); // shared "who sees what" lists always ready → first page loads don't wait ~3 s
    if (env.EXTRAS_ON) warmDaily(); // saved daily stats, whole history (background). Paused by default.

  },
  async close() {
    await client?.close();
  },

  /**
   * Live captures (services/live.js). Reads metadata by _id only (default index) → cheap on any Mongo.
   * ObjectId _id carries insert time → "everything inserted after T" = _id > ObjectId(T).
   */
  live: {
    /** Recent metadata docs: _id inserted at/after `sinceMs` (overlap handled by caller). */
    async since(sinceMs, limit = 1000) {
      const docs = await col(SCANS)
        .find(
          { _id: { $gte: ObjectId.createFromTime(Math.floor(sinceMs / 1000)) } },
          { projection: LIVE_PROJECTION },
        )
        .sort({ _id: 1 })
        .limit(limit)
        .toArray();
      return docs.filter((d) => d._id instanceof ObjectId).map(flat).map(liveDoc);
    },

    /** Re-check docs that had no image / no environment yet. */
    async byIds(ids) {
      if (!ids.length) return [];
      const docs = await col(SCANS)
        .find({ _id: { $in: ids.map((i) => new ObjectId(i)) } }, { projection: LIVE_PROJECTION })
        .toArray();
      return docs.map(flat).map(liveDoc);
    },

    /**
     * Captures that waited for the SDK edit and then got an owner (or were swapped) since `sinceMs`
     * → events for that owner only (`to`). Retakes get their owner at once and are announced the normal way.
     */
    async assignedSince(sinceMs) {
      const docs = await col(SCANS)
        .find(
          dashed({ assigned_at: { $gte: new Date(sinceMs) }, assigned_by: 'auto' }),
          { projection: { ...LIVE_PROJECTION, ...dashed({ assigned_to: 1, assigned_at: 1 }) } },
        )
        .map(flat)
        .limit(1000)
        .toArray();
      return docs
        .filter((d) => d._id instanceof ObjectId && d.assigned_at - d._id.getTimestamp() > 90_000)
        .map((d) => ({ ...liveDoc(d), to: String(d.assigned_to) }));
    },

    /** env_id → access keys ["client:<key>"] ('' = no client). Missing env = not in map. */
    async storesOf(envIds) {
      const map = new Map();
      if (!envIds.length) return map;
      const [rows, scans] = await Promise.all([
        col('environment').find({ env_id: { $in: envIds } }, { projection: { _id: 0, env_id: 1, client_name: 1 } }).toArray(),
        // New scans carry their own client.
        col(SCANS)
          .find(
            { env_id: { $in: envIds }, ...(PD ? {} : { started_at: { $exists: true } }) },
            { projection: { _id: 0, env_id: 1, [PD ? 'client_name' : 'client']: 1 } },
          )
          .map(flat)
          .toArray(),
      ]);
      for (const r of rows) map.set(r.env_id, [`client:${clientKey(r.client_name)}`]);
      for (const r of scans) if (!map.has(r.env_id)) map.set(r.env_id, [`client:${clientKey(r.client)}`]);
      return map;
    },

    /**
     * Value fingerprints of metadata docs inserted since `sinceMs`, newest first (by _id → default index).
     * Compared tick to tick → edits by any app (SDK, main app, this dashboard) and deletions.
     */
    async prints(sinceMs, limit) {
      const since = { _id: { $gte: ObjectId.createFromTime(Math.floor(sinceMs / 1000)) } };
      const [docs, results] = await Promise.all([
        PD ? [] : col(SCANS)
          .find(since, {
            projection: { env_id: 1, request_id: 1, mrp: 1, mfg_date: 1, expiry_date: 1, batch_no: 1, ean: 1, annotation_version: 1, img_url: 1, result_id: 1 },
          })
          .sort({ _id: -1 })
          .limit(limit)
          .toArray(),
        // New scans are edited in session_results (SDK /update_data + this dashboard).
        col(RESULTS)
          .find(since, { projection: { env_id: 1, request_id: 1, predicted: 1, edited_values: 1, edited_by: 1, updated_at: 1, ...(PD ? { dashboard_edited: 1 } : { dashboard_edited_values: 1 }) } })
          .map(flat)
          .sort({ _id: -1 })
          .limit(limit)
          .toArray(),
      ]);
      return [
        ...docs.map((d) => ({
          id: String(d._id),
          env: d.env_id ?? null,
          key: rowKeyOf(d),
          hash: JSON.stringify([d.mrp, d.mfg_date, d.expiry_date, d.batch_no, d.ean, d.annotation_version, d.img_url, d.result_id]),
        })),
        ...results.map((d) => ({
          id: String(d._id),
          env: d.env_id ?? null,
          key: rowKeyOf(d),
          hash: JSON.stringify([d.predicted, d.edited_values, d.dashboard_edited_values, d.edited_by, d.updated_at]),
        })),
      ]
        .sort((a, b) => b.id.localeCompare(a.id))
        .slice(0, limit);
    },

    /** Total metadata docs (collection metadata, no scan) — a drop means captures were deleted. */
    async count() {
      return col(SCANS).estimatedDocumentCount();
    },

    /** New captures announced → store scope caches (env id lists) are stale; lists must include the new ids. */
    onAnnounced() {
      refreshAccess();
    },

    /** Events this user may see (same client scope as lists). Throws 401 if account inactive. */
    async visibleTo(user, events) {
      const { clientKeys, member, envSet, own } = await scope(user.id);
      // Split team: shared old + own. New capture without an owner yet (ts = capture event, not an edit) → told later (`to`).
      if (member) return events.filter((e) => (e.to ? e.to === String(user.id) : envSet.has(e.env) && (!e.ts || own.has(e.env))));
      events = events.filter((e) => !e.to);
      if (!clientKeys) return events; // super admin
      return events.filter((e) => e.stores.some((k) => k.startsWith('client:') && clientKeys.has(k.slice(7))));
    },
  },

  users: {
    /** Login lookup. Returns null | user; throws 409 on duplicate email. */
    async findForLogin(email) {
      const found = await col('users')
        .find({ email: new RegExp(`^${escapeRe(email)}$`, 'i'), password: { $exists: true } })
        .project({ id: 1, name: 1, email: 1, password: 1, status: 1, role: 1, failed_login_count: 1, locked_until: 1 })
        .limit(2)
        .toArray();
      if (found.length > 1) throw new HttpError(409, 'Multiple accounts use this email — contact admin');
      const u = found[0];
      if (!u) return null;
      return {
        id: String(u.id ?? u._id),
        name: String(u.name ?? u.email),
        email: String(u.email),
        role: u.role != null ? String(u.role) : '',
        active: u.status !== false,
        passwordHash: String(u.password ?? ''),
        // Lockout fields are optional (old docs / main app never set them) → missing = clean.
        failedLoginCount: Number(u.failed_login_count) || 0,
        lockedUntil: u.locked_until instanceof Date ? u.locked_until : null,
      };
    },

    /**
     * Wrong password → count it (atomic, safe under parallel guesses). Count restarts when the last failure is
     * older than the window. Reaching the limit sets locked_until, longer for each further failure
     * (env.LOGIN_LOCK_STEPS_MS). Returns { lockedUntil: Date|null, count }.
     */
    async recordFailedLogin(userId) {
      const now = new Date();
      const windowStart = new Date(now.getTime() - env.LOGIN_WINDOW_MS);
      const u = await col('users').findOneAndUpdate(
        userFilter(userId),
        [
          {
            $set: {
              failed_login_count: {
                $cond: [
                  { $gt: [{ $ifNull: ['$last_failed_login_at', null] }, windowStart] },
                  { $add: [{ $ifNull: ['$failed_login_count', 0] }, 1] },
                  1,
                ],
              },
              last_failed_login_at: now,
            },
          },
          {
            $set: {
              locked_until: {
                $cond: [
                  { $gte: ['$failed_login_count', env.LOGIN_MAX_ATTEMPTS] },
                  // Progressive: step = failures past the limit, capped at the last step.
                  {
                    $add: [
                      now,
                      {
                        $arrayElemAt: [
                          env.LOGIN_LOCK_STEPS_MS,
                          { $min: [{ $subtract: ['$failed_login_count', env.LOGIN_MAX_ATTEMPTS] }, env.LOGIN_LOCK_STEPS_MS.length - 1] },
                        ],
                      },
                    ],
                  },
                  { $ifNull: ['$locked_until', null] },
                ],
              },
            },
          },
        ],
        { returnDocument: 'after', projection: { locked_until: 1, failed_login_count: 1 } },
      );
      const until = u?.locked_until;
      return { lockedUntil: until instanceof Date && until > now ? until : null, count: Number(u?.failed_login_count) || 0 };
    },

    /**
     * Sign-in / own-password event → annotation_audit (same shape as admin entries: at, by, action, target, changes).
     * Kept forever like the rest of the audit log. Never pass passwords here.
     */
    async logAuthEvent(entry) {
      if (!auditIndexReady) {
        auditIndexReady = true; // try once per process; adding an index never changes existing entries
        await col('annotation_audit')
          .createIndex({ at: -1, _id: -1 })
          .catch((e) => console.warn(`[audit] index: ${e.message}`));
      }
      await col('annotation_audit').insertOne({ at: new Date(), ...entry });
    },

    /** Successful sign-in → reset the counter (only called when there was something to clear). */
    async clearFailedLogins(userId) {
      await col('users').updateOne(userFilter(userId), { $unset: { failed_login_count: '', last_failed_login_at: '', locked_until: '' } });
    },

    /** Stored hash for password change (null = no user / no password). */
    async passwordHashOf(userId) {
      const u = await col('users').findOne({ id: userId }, { projection: { password: 1, status: 1 } });
      if (!u || u.status === false) throw new HttpError(401, 'Account not active');
      return u.password ? String(u.password) : null;
    },

    /** User changes own password. */
    async setOwnPassword(userId, hash) {
      await col('users').updateOne(
        { id: userId },
        { $set: { password: hash, must_change_password: false, password_changed_at: new Date(), updatedAt: new Date() } },
      );
    },
  },

  documents: {
    async list(f, user) {
      const { page, pageSize, status } = f;
      const empty = emptyCounts();
      // Plain list (All tab, no value filters): page of 15 first, details for those 15 only.
      // Tab counts come from /documents/counts (cached) → counts null here.
      if (canGoLight(f)) {
        const { keys, total } = await lightKeys(f, user, { skip: (page - 1) * pageSize, limit: pageSize });
        return { items: await toDtos(await rowsByKeys(keys)), total, counts: null };
      }
      const head = await filteredRows(f, user);
      if (!head) return { items: [], total: 0, counts: empty };
      const [res] = await col(SCANS)
        .aggregate(
          [
            ...head,
            {
              $facet: {
                counts: [{ $group: { _id: '$status', n: { $sum: 1 } } }],
                items: [
                  ...(status === 'all' ? [] : [{ $match: { status } }]),
                  { $sort: { ts: -1, _id: -1 } },
                  { $skip: (page - 1) * pageSize },
                  { $limit: pageSize },
                ],
              },
            },
          ],
          { allowDiskUse: true },
        )
        .toArray();
      const counts = { ...empty };
      for (const c of res.counts) counts[c._id] = c.n;
      counts.all = counts.ok + counts.near_expiry + counts.expired;
      return { items: await toDtos(res.items), total: counts[status], counts };
    },

    /** Captures per IST day in [from, to] + latest day with data — calendar dots. */
    async dayCounts({ from, to, ...f }, user) {
      const s0 = await scope(user.id);
      const key = `${s0.superAdmin ? 'nhq' : user.id}|${f.client ?? ''}|${from}|${to}`;
      const now = Date.now();
      for (const [k, v] of daysCache) if (now - v.at >= DAYS_TTL_MS) daysCache.delete(k);
      const hit = daysCache.get(key);
      if (hit) return hit.value;
      const value = mongoRepo.documents.dayCountsRaw({ from, to, ...f }, user);
      daysCache.set(key, { at: now, value });
      value.catch(() => daysCache.delete(key));
      while (daysCache.size > 200) daysCache.delete(daysCache.keys().next().value);
      return value;
    },

    /**
     * Calendar: which IST days in [from, to] have captures (count = 1, dots only) + latest day with data.
     * Non-members: raw docs bucketed by day (no grouping by request, no join). Members: grouped rows (owner rules).
     */
    async dayCountsRaw({ from, to, ...f }, user) {
      const envIds = await scopedEnvIds(user.id, f);
      if (!envIds.length) return { days: [], latest: null };
      const w = istWindow(from, to);
      const t = { $gte: w.start, $lte: w.end };
      const rawDays = envIds.member
        ? null
        : col(SCANS)
            .aggregate(
              [
                { $match: PD ? { created_at: t } : { $or: [{ timestamp: t }, { started_at: t }] } },
                ...rawScopeStage(envIds),
                { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: { $add: [{ $ifNull: [PD ? '$created_at' : '$started_at', '$timestamp'] }, IST_OFFSET_MS] } } } } },
                { $project: { count: { $literal: 1 } } },
                { $sort: { _id: 1 } },
              ],
              { allowDiskUse: true },
            )
            .toArray();
      // Two small queries instead of one full scan: days in the visible window, and the newest capture.
      const [days, latestTs0] = await Promise.all([
        rawDays ?? col(SCANS)
          .aggregate(
            [
              ...tsStages(envIds, { from, to }),
              { $match: { ts: { $gte: w.start, $lte: w.end } } },
              {
                $group: {
                  _id: { $dateToString: { format: '%Y-%m-%d', date: { $add: ['$ts', IST_OFFSET_MS] } } },
                  count: { $sum: 1 },
                },
              },
              { $sort: { _id: 1 } },
            ],
            { allowDiskUse: true },
          )
          .toArray(),
        latestTsOf(envIds),
      ]);
      const res = { days };
      let latestTs = latestTs0;
      // Split team member: open on the latest day with captures assigned to THEM (not shared ones).
      if ((await scope(user.id)).member) {
        const own = await owners();
        const mine = envIds.filter((e) => own.get(e)?.has(String(user.id)));
        mine.member = String(user.id);
        if (mine.length) {
          const r = await latestTsOf(mine);
          if (r) latestTs = r;
        }
      }
      return {
        days: res.days.map((d) => ({ date: d._id, count: d.count })),
        latest: latestTs ? new Date(latestTs.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10) : null,
      };
    },

    /** Dropdown options within user scope. noClient = captures without client exist (super admin only). */
    async filterOptions(user) {
      const s = await scope(user.id);
      return {
        clients: [...new Set(s.rows.map((r) => r.client).filter(Boolean))].sort((x, y) => x.localeCompare(y)),
        noClient: s.rows.some((r) => !r.client),
      };
    },

    /** Grouped list. by = 'ean' (with batch count) | 'batch' (usually inside f.ean). */
    async groups(by, f, user) {
      const { page, pageSize, status } = f;
      const counts = emptyCounts();
      const head = await filteredRows(f, user);
      if (!head) return { items: [], total: 0, counts };
      const field = by === 'ean' ? '$ean' : '$batch';
      const [res] = await col(SCANS)
        .aggregate(
          [
            ...head,
            {
              $facet: {
                counts: [{ $group: { _id: '$status', n: { $sum: 1 } } }],
                groups: [
                  ...(status === 'all' ? [] : [{ $match: { status } }]),
                  {
                    $group: {
                      _id: keyOf(field),
                      total: { $sum: 1 },
                      ok: statusCount('ok'),
                      near_expiry: statusCount('near_expiry'),
                      expired: statusCount('expired'),
                      latest: { $max: '$ts' },
                      ...(by === 'ean' ? { batchSet: { $addToSet: keyOf('$batch') } } : {}),
                    },
                  },
                  ...(by === 'ean' ? [{ $addFields: { batches: { $size: '$batchSet' } } }, { $project: { batchSet: 0 } }] : []),
                  // EANs: most batches first (then most captures, newest). Batches: newest first.
                  { $sort: by === 'ean' ? { batches: -1, total: -1, latest: -1, _id: 1 } : { latest: -1, _id: 1 } },
                ],
              },
            },
          ],
          { allowDiskUse: true },
        )
        .toArray();
      for (const c of res.counts) counts[c._id] = c.n;
      counts.all = counts.ok + counts.near_expiry + counts.expired;
      const start = (page - 1) * pageSize;
      return {
        total: res.groups.length,
        counts,
        items: res.groups.slice(start, start + pageSize).map((x) => ({
          key: x._id,
          total: x.total,
          ...(by === 'ean' ? { batches: x.batches } : {}),
          counts: { ok: x.ok, near_expiry: x.near_expiry, expired: x.expired },
          latest: iso(x.latest)?.toISOString() ?? null,
        })),
      };
    },

    /** Edit stats over scoped captures in [from, to] (capture day). */
    editStats(f, user) {
      if (f.detail) return exportSlot(() => mongoRepo.documents.editStatsRaw(f, user));
      return memo('stats', user, f, () => mongoRepo.documents.editStatsRaw(f, user));
    },
    accuracy(f, user) {
      return memo('accuracy', user, f, () => mongoRepo.documents.accuracyRaw(f, user));
    },

    /** Edit stats over scoped captures in [from, to] (capture day). */
    async editStatsRaw({ from, to, client, detail }, user) {
      if (!detail) {
        const fast = await statsFromDaily({ from, to, client }, user);
        if (fast) return fast;
      }
      const envIds = await scopedEnvIds(user.id, { client });
      if (!envIds.length) return computeEditStats([], { detail });
      const rows = await col(SCANS)
        .aggregate(rowStages(envIds, { from, to }), { allowDiskUse: true })
        .toArray();
      // Every row counts (same total as the table, 2026-12-04) except images marked invalid. Scans without a result = images with no edits.
      const dtos = await toDtos(rows);
      rows.length = 0; // raw rows not needed any more → free them before the (big) stats are built
      const stats = computeEditStats(dtos, { detail });
      if (detail && stats.rows?.length) await addScanTimings(stats.rows);
      return stats;
    },

    /** Accuracy page: approved new scans in [from, to] → Model / GRN vs approved values (lib/accuracy.js). */
    async accuracyRaw({ from, to, client, view = 'edited' }, user) {
      const fast = await accuracyFromDaily({ from, to, client, view }, user);
      if (fast) return fast;
      const all = view === 'all';
      const envIds = await scopedEnvIds(user.id, { client });
      if (!envIds.length) return { ...computeAccuracy([], { total: 0 }), view: all ? 'all' : 'edited', autoSkipped: 0, autoIncluded: 0 };
      const [rows, s] = await Promise.all([rowsFor(envIds, { from, to }, ACC_TAIL), scope(user.id)]);
      // edited = GRN-edited captures only (2026-11-28). all = every GRN-uploaded capture, auto approved included (2026-12-03).
      const inView = rows.filter((r) => r.scan && !r.noResult && (all ? r.grnUpdated : r.grnEdited));
      const pool = inView.filter((r) => !r.invalid); // image marked invalid → not scored
      const approved = pool.filter(isApprovedRow);
      const names = approved.length ? await userNames() : null;
      const clientOf = new Map(s.rows.map((x) => [x.env, x.client]));
      // Auto approved, operator changed nothing → scan = GRN on all fields, nothing to score; count only.
      const autoSkipped = all ? 0 : rows.filter((r) => r.scan && !r.noResult && !r.grnEdited && r.autoApproved && isApprovedRow(r)).length;
      const autoIncluded = all ? approved.filter((r) => r.autoApproved).length : 0;
      return {
        ...computeAccuracy(approved.map((r) => accuracyItem(r, clientOf.get(r.env) ?? '', names)), { total: pool.length }),
        view: all ? 'all' : 'edited',
        autoSkipped,
        autoIncluded,
        invalidSkipped: inView.length - pool.length,
      };
    },

    /**
     * Plotted images: scoped captures in range (+ GRN uploaded / GRN edited), oldest first.
     * Values per source in DTO metadata shape; sdk / dash null when that side never changed a value.
     */
    async plotRows({ from, to, client, grnUpdated, grnEdited }, user) {
      const head = await filteredRows({ from, to, client, grnEdited }, user);
      if (!head) return [];
      const rows = await col(SCANS)
        .aggregate(
          [
            ...head,
            ...(grnUpdated ? [{ $match: { grnUpdated: true } }] : []),
            { $sort: { ts: 1, _id: 1 } },
            {
              $project: {
                ts: 1, img: 1, images: 1, srImages: 1, streamUrl: 1, scanId: 1, scan: 1, sdkEdited: 1, dashEdited: 1, grnEdited: 1, grnRaw: 1,
                mrp: 1, mfg: 1, exp: 1, batch: 1, pMrp: 1, pMfg: 1, pExp: 1, pBatch: 1, sMrp: 1, sMfg: 1, sExp: 1, sBatch: 1,
                invalid: 1, invalidReason: 1,
              },
            },
          ],
          { allowDiskUse: true },
        )
        .toArray();

      // request_id (metadata) + store_code (session_results) of each scan, in chunks.
      const scanIds = rows.map((r) => r.scanId).filter(Boolean);
      const reqOf = new Map();
      const storeOf = new Map();
      for (let i = 0; i < scanIds.length; i += 1000) {
        const ids = scanIds.slice(i, i + 1000);
        if (PD) {
          const docs = await col(SCANS).find({ _id: { $in: ids } }, { projection: { request_id: 1, [dash('store_code')]: 1 } }).map(flat).toArray();
          for (const d of docs) {
            if (String(d.request_id ?? '').trim()) reqOf.set(String(d._id), String(d.request_id).trim());
            if (d.store_code) storeOf.set(String(d._id), String(d.store_code));
          }
          continue;
        }
        const [metas, srs] = await Promise.all([
          col(SCANS).find({ _id: { $in: ids } }, { projection: { request_id: 1 } }).toArray(),
          col(RESULTS).find({ metadata_id: { $in: ids } }, { projection: { metadata_id: 1, store_code: 1 } }).toArray(),
        ]);
        for (const m of metas) if (m.request_id != null) reqOf.set(String(m._id), String(m.request_id));
        for (const s of srs) if (s.store_code) storeOf.set(String(s.metadata_id), String(s.store_code));
      }

      return rows.map((r) => {
        const captured = metaOf({ mrp: r.pMrp, mfg: r.pMfg, exp: r.pExp, batch: r.pBatch });
        const sdk = r.scan ? metaOf({ mrp: r.sMrp, mfg: r.sMfg, exp: r.sExp, batch: r.sBatch }) : captured;
        const photo = r.scan ? scanImages(r)[0]?.url : r.img;
        return {
          id: String(r._id),
          requestId: (r.scanId && reqOf.get(String(r.scanId))) || null,
          storeCode: (r.scanId && storeOf.get(String(r.scanId))) || null,
          capturedAt: iso(r.ts)?.toISOString() ?? null,
          photo: photo || null,
          stream: r.scan ? streamUrl(r.streamUrl) : null, // video only → a frame is used
          grnEdited: !!r.grnEdited,
          invalid: !!r.invalid, // INVALID tag on the image
          invalidReason: r.invalidReason ?? null,
          captured,
          grn: grnMeta(r.grnRaw),
          sdk: r.sdkEdited ? sdk : null,
          dash: r.dashEdited ? metaOf(r) : null,
          // What the dashboard edit changed from (SDK result) → only differing fields shown as edited.
          beforeDash: sdk,
        };
      });
    },

    /** Stats drill-down list: scoped captures in range + search, filtered by edit rules in JS. */
    async edited(f, user) {
      return editedPage(await editedRows(f, user), f);
    },

    async editedIds(f, user) {
      return editedPage(await editedRows(f, user), { ...f, pageSize: Infinity }).items.map((d) => d.id);
    },

    async get(id, user) {
      const raw = await accessibleRaw(user.id, id);
      return (await toDtos([raw]))[0];
    },

    /** Status tab counts for a list filter (full rows → heavy): cached 1 min, one answer shared by NHQ users. */
    counts(f, user) {
      const { page: _p, pageSize: _s, status: _st, ...rest } = f;
      return memo('counts', user, rest, async () => {
        const counts = emptyCounts();
        const head = await filteredRows(rest, user);
        if (!head) return counts;
        const res = await col(SCANS)
          .aggregate([...head, { $group: { _id: '$status', n: { $sum: 1 } } }], { allowDiskUse: true })
          .toArray();
        for (const c of res) counts[c._id] = c.n;
        counts.all = counts.ok + counts.near_expiry + counts.expired;
        return counts;
      });
    },

    /** Ordered ids (same filter + sort as list) — for prev/next navigation. */
    async orderedIds(f, user) {
      const { status } = f;
      if (canGoLight(f)) return (await lightKeys(f, user)).keys;
      const head = await filteredRows(f, user);
      if (!head) return [];
      const rows = await col(SCANS)
        .aggregate(
          [
            ...head,
            ...keeping(f, status === 'all' ? [] : [{ $match: { status } }]),
            { $sort: { ts: -1, _id: -1 } },
            { $project: { _id: 1 } },
          ],
          { allowDiskUse: true },
        )
        .toArray();
      return rows.map((r) => r._id);
    },

    /**
     * Approve a new scan. 'metadata' → values as shown are final (metadata_status).
     * 'grn' → GRN values written into the scan (blank GRN fields keep the current value), then final (grn_status).
     * Values then equal GRN on all fields → both statuses (source auto).
     */
    async approve(id, source, user) {
      clearResults();
      const raw = await accessibleRaw(user.id, id);
      const cur = (await toDtos([raw]))[0];
      const scan = scanOf(raw);
      if (!scan || cur.noResult) throw new HttpError(409, 'Only new scans with a saved result can be approved');
      if (cur.invalid) throw new HttpError(409, INVALID_MSG);
      const sr = await col(RESULTS).findOne(resultOf(scan._id), { projection: { [dash('grn')]: 1 } }).then(flat);
      const g = grnMeta(sr?.grn);
      let values = cur.metadata;
      if (source === 'grn') {
        if (!g) throw new HttpError(409, 'No GRN data for this capture');
        values = withGrn(cur.metadata, g);
      }
      const row = diffFields(cur.metadata, values).length ? await updateScan(id, scan, cur, values, user) : cur;
      return writeApproval(scan, row, sameAsGrn(row.metadata, g) ? 'auto' : source, user, sr?.grn);
    },

    /**
     * "Invalid data" (bad photo / no photo or video / not for this project) → session_results.is_invalid + who / when / optional reason,
     * approval removed. Left out of edit stats + accuracy, never auto approved. invalid false → fields removed again
     * (values = GRN → auto approved like any other capture).
     */
    async setInvalid(id, { invalid, reason }, user) {
      clearResults();
      const raw = await accessibleRaw(user.id, id);
      const scan = scanOf(raw);
      if (!scan || raw.noResult) throw new HttpError(409, 'Only new scans with a saved result can be marked invalid');
      if (invalid) {
        await col(RESULTS).updateOne(
          resultOf(scan._id),
          {
            $set: dashed({ is_invalid: true, invalid_by: user.id, invalid_at: new Date(), ...(reason ? { invalid_reason: reason } : {}) }),
            ...(reason ? {} : { $unset: dashed({ invalid_reason: '' }) }),
          },
        );
        await clearApproval(scan, raw.env);
      } else {
        await col(RESULTS).updateOne(
          resultOf(scan._id),
          { $unset: dashed({ is_invalid: '', invalid_reason: '', invalid_by: '', invalid_at: '' }) },
        );
        await autoApproveEnvs([raw.env]);
      }
      return getRow(id);
    },

    async update(id, metadata, user) {
      clearResults();
      const raw = await accessibleRaw(user.id, id);
      const cur = (await toDtos([raw]))[0];
      if (cur.invalid) throw new HttpError(409, INVALID_MSG);
      // New scan → edit the shown scan's session_results. The reading (all 4 boxes) is final:
      // approved right away (source typed), even if unchanged; statuses say which side it matched.
      const scan = scanOf(raw);
      if (scan) {
        const sr = await col(RESULTS).findOne(resultOf(scan._id), { projection: { [dash('grn')]: 1 } }).then(flat);
        const row = diffFields(cur.metadata, metadata).length ? await updateScan(id, scan, cur, metadata, user) : cur;
        return writeTyped(scan, row, cur.metadata, user, sr?.grn);
      }
      const [latest] = await col(SCANS).find({ env_id: raw.env }).sort({ timestamp: -1 }).limit(1).toArray();
      const now = new Date();
      const updated = await col(SCANS).findOneAndUpdate(
        { _id: latest._id, annotation_version: latest.annotation_version ?? null }, // optimistic lock
        {
          $set: {
            // Blank field = not on photo → null.
            mfg_date: metadata.mfgDate ? new Date(`${metadata.mfgDate}T00:00:00Z`) : null,
            expiry_date: metadata.expiryDate ? new Date(`${metadata.expiryDate}T00:00:00Z`) : null,
            batch_no: metadata.batchNumber || null,
            mrp: metadata.mrp,
            edited_by: user.name || user.email,
            edited_at: now,
            annotation_version: cur.version + 1,
          },
          $push: {
            annotation_history: {
              version: cur.version,
              metadata: cur.metadata,
              editedBy: cur.updatedBy ?? 'system',
              editedAt: cur.updatedAt,
            },
          },
        },
        { returnDocument: 'after' },
      );
      if (!updated) throw new HttpError(409, 'Capture changed meanwhile — reload and retry');
      return getRow(id);
    },
  },

  /**
   * Product data for the neo_QA mobile app (routes/qcrApp.js). Read-only, no images.
   * session_results.store_id / user_id = the other app's store / user _id (the user who took the photo).
   * One row per scan, recaptures left out. Values shown = predicted + SDK edits + dashboard edits (dashboard wins).
   * Capture count = sum of qty over rows with an EAN; qty 0 / missing / not a number counts as 1.
   */
  qcrApp: {
    products: (args) => qcrAppProducts(db, args),
  },

  /** Azorte store report for the trends backend (routes/qcrReport.js, repos/qcrReport.js). Read-only. */
  qcrReport: {
    summary: (args) => qcrReportSummary(db, args),
    products: (args) => qcrReportProducts(db, args),
  },

  sessionResults: {
    /**
     * Write GRN revalidation data from the "OCR vs GRN" Excel sheet into session_results.
     * For each request_id finds the latest metadata doc (latest recapture), then updates
     * the matching session_results doc under a `grn` sub-key. Idempotent on re-upload.
     */
    async upsertGrnData(records, { storeCode = null } = {}) {
      clearResults();
      if (!records.length) return { inserted: 0, updated: 0, skipped: 0 };

      const requestIds = records.map((r) => r.request_id);

      // Find the latest metadata doc per request_id (there may be multiple recaptures).
      const metadataDocs = PD ? await latestByRequest(requestIds) : await col(SCANS)
        .find(
          { request_id: { $in: requestIds }, started_at: { $exists: true } },
          { projection: { _id: 1, env_id: 1, request_id: 1, started_at: 1, is_recapture: 1 } },
        )
        .sort({ is_recapture: -1, started_at: -1 }) // recapture wins; latest wins among ties
        .toArray();

      // Keep the first (highest-priority) _id per request_id.
      const latestMetaId = new Map();
      for (const doc of metadataDocs) {
        const reqId = String(doc.request_id);
        if (!latestMetaId.has(reqId)) latestMetaId.set(reqId, doc._id);
      }

      if (!latestMetaId.size) return { inserted: 0, updated: 0, skipped: records.length };

      const recordByReqId = new Map(records.map((r) => [r.request_id, r]));
      const now = new Date();
      const startedOf = new Map(metadataDocs.map((d) => [String(d._id), d.started_at]));
      const dayCounts = new Map(); // IST capture day → captures that got GRN

      const ops = [];
      for (const [reqId, metadataId] of latestMetaId) {
        const r = recordByReqId.get(reqId);
        if (!r) continue;
        const t = startedOf.get(String(metadataId));
        const day = t instanceof Date && !Number.isNaN(t.getTime()) ? istDay(t) : 'unknown';
        dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
        const { request_id, ...grnFields } = r;
        ops.push({
          updateOne: {
            filter: resultOf(metadataId),
            // store_code from the file name; never cleared when a later file has none.
            update: { $set: dashed({ grn: { ...grnFields, uploaded_at: now }, ...(storeCode ? { store_code: storeCode } : {}) }) },
          },
        });
      }

      if (!ops.length) return { inserted: 0, updated: 0, skipped: records.length };

      const result = await col(RESULTS).bulkWrite(ops, { ordered: false });
      // Values = GRN on all fields → approved automatically.
      const envIds = [...new Set(metadataDocs.filter((d) => recordByReqId.has(String(d.request_id))).map((d) => d.env_id).filter(Boolean))];
      const { autoApproved } = await autoApproveEnvs(envIds);
      return {
        inserted: 0,
        updated: result.modifiedCount,
        skipped: records.length - latestMetaId.size,
        autoApproved,
        // Capture day (IST) of the captures that got GRN data, oldest first.
        byDay: [...dayCounts].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count })),
      };
    },

    /**
     * One-off backfill: old approvals → metadata_status / grn_status, then auto approve every capture with GRN,
     * then rebuild all accuracy docs.
     */
    async backfillApprovals({ dry = false } = {}) {
      if (PD) throw new HttpError(409, 'Not needed for the backup data');
      clearResults();
      const ids = (await col(RESULTS).find({ grn: { $exists: true } }, { projection: { metadata_id: 1 } }).toArray()).map((d) => d.metadata_id);
      const envIds = [];
      for (let i = 0; i < ids.length; i += 1000) {
        const docs = await col(SCANS).find({ _id: { $in: ids.slice(i, i + 1000) } }, { projection: { env_id: 1 } }).toArray();
        envIds.push(...docs.map((d) => d.env_id).filter(Boolean));
      }
      if (dry) {
        const oldCount = await col(RESULTS).countDocuments({ approval: { $exists: true }, metadata_status: { $exists: false } });
        return { converted: oldCount, ...(await autoApproveEnvs([...new Set(envIds)], { dry: true })) };
      }
      const old = await col(RESULTS)
        .find({ approval: { $exists: true }, metadata_status: { $exists: false } }, { projection: { 'approval.source': 1, 'approval.at': 1 } })
        .toArray();
      for (const d of old) {
        const st = d.approval?.source === 'grn' ? STATUS_OF.grn : STATUS_OF.metadata;
        await col(RESULTS).updateOne(
          { _id: d._id },
          { $set: { ...st, 'approval.source': d.approval?.source === 'grn' ? 'grn' : 'metadata', 'approval.first_at': d.approval?.at ?? new Date() } },
        );
      }
      const auto = await autoApproveEnvs([...new Set(envIds)]);
      const clients = [...new Set((await scanEnvs()).map((x) => x.client))];
      const rebuilt = [];
      for (const c of clients) rebuilt.push(await rebuildAccuracy(c));
      return { converted: old.length, ...auto, accuracy: rebuilt.filter((r) => r.groups) };
    },
  },
};


// Writes → clear cached stats/accuracy again once done (a stats call that ran during the write may have cached old numbers),
// and drop saved daily stats + daily accuracy they touch (edit / approve → that capture's day; GRN upload / backfill → every day).
for (const name of ['approve', 'update', 'setInvalid', 'upsertGrnData', 'backfillApprovals']) {
  const fn = mongoRepo.documents[name];
  mongoRepo.documents[name] = async function (...args) {
    try {
      return await fn.apply(this, args);
    } finally {
      try {
        if (name === 'approve' || name === 'update' || name === 'setInvalid') await dropDaysOf([String(args[0])]);
        else if (name === 'upsertGrnData' || !args[0]?.dry) await Promise.all([col(DAILY).deleteMany({}), col(ACC_DAILY).deleteMany({})]);
      } catch (e) {
        console.warn(`[stats] drop saved days failed: ${e.message}`);
      }
      clearResults();
    }
  };
}

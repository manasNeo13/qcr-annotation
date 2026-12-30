/**
 * MongoDB repo over the main QCR app collections.
 *   session_results — the ONLY source of captures (2026-12-30): one doc per scan. Rows = scans that are not retakes,
 *                 day = created_at (IST). Rule: lib/rowKey.js. Values = predicted + edited_values (SDK) +
 *                 dashboard_edited_values (dashboard wins). Split team owner = assigned_to on the row's doc.
 *   users       — login (scrypt); access by assigned clients (users.clients ↔ session_results.client_name), NHQ sees all
 *   store       — store ids (field `id`)
 * `metadata` / `environment` are not read (only once, to copy the old split team owners: repos/split.js).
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
import { ROWS_ONLY, baseOf, isRetake, toIds } from '../lib/rowKey.js';
import { qcrReportProducts, qcrReportSummary } from './qcrReport.js';

const ACCESS_TTL_MS = 60_000;

let client;
let db;
const col = (n) => db.collection(n);
/** Raw db handle for sibling modules (repos/admin.js). */
export const getDb = () => db;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── Access ────────────────────────────────────────────────────────────────
const accessCache = new Map(); // userId → { at, superAdmin, member, clientKeys }
/** Drop cached scope (user's clients / role / status changed, team / assignments moved). No id = everyone. */
export const clearAccessCache = (userId) => {
  clearResults();
  if (userId) return accessCache.delete(userId);
  accessCache.clear();
  namesOfClients = null;
};

/** Light refresh after new captures / auto-assign: a new client shows up right away. */
export const refreshAccess = () => {
  namesOfClients = null;
};

/** Client key of a capture: client_name trimmed + lowercased; '' = no client. */
const clientKey = (v) => String(v ?? '').trim().toLowerCase();

/** Client names exactly as stored in session_results. Cached 1 min (distinct on an indexed field). */
let namesOfClients = null; // { at, list: Promise<string[]> }
function clientNames() {
  if (namesOfClients && Date.now() - namesOfClients.at < ACCESS_TTL_MS) return namesOfClients.list;
  const next = { at: Date.now(), list: col('session_results').distinct('client_name') };
  namesOfClients = next;
  next.list.catch(() => namesOfClients === next && (namesOfClients = null));
  return next.list;
}

/**
 * Per-user scope by CLIENT (stores ignored). Cached 1 min.
 *   NHQ (super admin) → every capture, incl. captures with no client.
 *   Split team member → every client: unassigned captures + captures assigned to them (repos/split.js).
 *   Others → captures whose client_name is in users.clients. None assigned → nothing.
 * clientKeys: null = all; else Set of client keys.
 */
async function scope(userId) {
  const hit = accessCache.get(userId);
  if (hit && Date.now() - hit.at < ACCESS_TTL_MS) return hit;
  const user = await col('users').findOne({ id: userId }, { projection: { role: 1, status: 1, clients: 1, split_team: 1 } });
  if (!user || user.status === false) throw new HttpError(401, 'Account not active');
  const superAdmin = isSuperAdmin(roleKey(user.role));
  const member = !superAdmin && user.split_team === true;
  const clientKeys = superAdmin || member ? null : new Set(clientsOf(user).map(clientKey).filter(Boolean));
  const s = { at: Date.now(), superAdmin, member, clientKeys };
  accessCache.set(userId, s);
  return s;
}

/** session_results filter: these client keys only ('' = no client). null = no such client. */
async function clientMatch(wanted) {
  const raw = (await clientNames()).filter((n) => wanted(clientKey(n)));
  if (wanted('')) raw.push(null); // null also matches docs without the field
  return raw.length ? { client_name: { $in: [...new Set(raw)] } } : null;
}

/**
 * Brand-new unassigned rows wait ~2 min for the SDK edit before they get an owner (repos/split.js) → hidden from
 * members meanwhile, else two people could open the same one. Still no owner after 10 min → shown to all members.
 */
const HOLD_MS = 10 * 60_000;

/**
 * session_results filter for the rows this user may see (optionally one client). NONE_KEY = captures with no client.
 * null = nothing in scope.
 */
async function rowsMatch(userId, { client } = {}) {
  const s = await scope(userId);
  const match = { ...ROWS_ONLY };
  if (client || s.clientKeys) {
    const pick = client ? (client === NONE_KEY ? '' : clientKey(client)) : null;
    const c = await clientMatch((k) => (pick == null || k === pick) && (!s.clientKeys || s.clientKeys.has(k)));
    if (!c) return null;
    Object.assign(match, c);
  }
  if (s.member) {
    match.$or = [
      { assigned_to: String(userId) },
      { assigned_to: null, _id: { $lt: ObjectId.createFromTime(Math.floor((Date.now() - HOLD_MS) / 1000)) } },
    ];
  }
  return match;
}

/** IST day range on capture time (created_at). No range = all dates. */
const dayMatch = ({ from, to } = {}) => {
  if (!from) return {};
  const w = istWindow(from, to);
  return { created_at: { $gte: w.start, $lte: w.end } };
};

// ── Scan timings (CSV detail) ────────────────────────────────────────────
const isoOrNull = (v) => {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
};

/** CSV detail: ids + capture time of each row (session_results has no per-step timings). */
function addScanTimings(rows, raws) {
  const byId = new Map(raws.map((r) => [r._id, r]));
  for (const r of rows) {
    const d = byId.get(r.id);
    r.requestId = d?.req ?? null;
    r.envId = d?.env ?? null;
    r.startedAt = isoOrNull(d?.ts);
  }
}

// ── Aggregation ──────────────────────────────────────────────────────────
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
/** Text → number (null if not a number). Text → trimmed upper case ('' if missing). */
const toNum = (x) => ({ $convert: { input: x, to: 'double', onError: null, onNull: null } });
const normText = (x) => ({ $toUpper: { $trim: { input: { $ifNull: [{ $toString: x }, ''] } } } });

/** Editor name for edits made outside this dashboard (root ≠ predicted, no edited_by). */
export const STORE_USER = SDK_EDITOR;

/**
 * Rows ($match on session_results, rows only) → their latest retake, if any (same rule as baseOf in lib/rowKey.js):
 * same env_id + client, taken after this row and before the next row that reuses the env_id.
 */
const ownRetake = [
  // Blank env_id → looks up its own _id = matches nothing (never every other blank one).
  { $project: { _id: 1, base: '$$ROOT', famKey: { $cond: [{ $in: [{ $ifNull: ['$env_id', ''] }, ['', ' ']] }, '$_id', '$env_id'] } } },
  { $lookup: { from: 'session_results', localField: 'famKey', foreignField: 'env_id', as: 'fam' } },
  {
    $addFields: {
      fam: {
        $filter: {
          input: '$fam',
          as: 'f',
          cond: {
            $and: [
              { $eq: [{ $ifNull: ['$$f.client_name', null] }, { $ifNull: ['$base.client_name', null] }] },
              { $eq: [{ $type: '$$f.created_at' }, 'date'] },
              { $gte: ['$$f.created_at', '$base.created_at'] },
              { $ne: ['$$f._id', '$_id'] },
            ],
          },
        },
      },
    },
  },
  {
    $addFields: {
      // Next row with the same env_id: later time, or same time with a higher _id.
      next: {
        $min: {
          $map: {
            input: {
              $filter: {
                input: '$fam',
                as: 'f',
                cond: {
                  $and: [
                    { $ne: ['$$f.is_recapture', true] },
                    { $or: [{ $gt: ['$$f.created_at', '$base.created_at'] }, { $gt: ['$$f._id', '$_id'] }] },
                  ],
                },
              },
            },
            as: 'f',
            in: '$$f.created_at',
          },
        },
      },
    },
  },
  {
    $addFields: {
      take: {
        $max: {
          $map: {
            input: {
              $filter: {
                input: '$fam',
                as: 'f',
                cond: {
                  $and: [
                    { $eq: ['$$f.is_recapture', true] },
                    { $or: [{ $eq: [{ $ifNull: ['$next', null] }, null] }, { $lt: ['$$f.created_at', '$next'] }] },
                  ],
                },
              },
            },
            as: 'f',
            in: { t: '$$f.created_at', id: '$$f._id', doc: '$$f' },
          },
        },
      },
    },
  },
  { $project: { base: 1, sr: { $ifNull: ['$take.doc', '$base'] }, recaptured: { $eq: [{ $type: '$take' }, 'object'] } } },
];

/**
 * session_results → full rows with values + status. match = which rows (rowsMatch + dayMatch, or ids).
 * sr = the shown scan (latest retake, else the row itself); edits / approvals are written to it (scanId).
 */
function rowStages(match) {
  const today = startOfToday();
  return [
    { $match: { ...match, ...ROWS_ONLY } },
    ...ownRetake,
    // sdk = predicted + SDK edits (edited_values). cur = sdk + dashboard edits (dashboard wins).
    { $addFields: { sdk: { $mergeObjects: [{ $ifNull: ['$sr.predicted', {}] }, { $ifNull: ['$sr.edited_values', {}] }] } } },
    { $addFields: { cur: { $mergeObjects: ['$sdk', { $ifNull: ['$sr.dashboard_edited_values', {}] }] } } },
    {
      $project: {
        _id: { $toString: '$_id' },
        ts: '$base.created_at',
        env: { $ifNull: ['$base.env_id', null] },
        client: { $ifNull: ['$base.client_name', null] },
        assignee: { $ifNull: ['$base.assigned_to', null] },
        scanId: '$sr._id',
        req: { $convert: { input: { $ifNull: ['$sr.request_id', '$base.request_id'] }, to: 'string', onError: null, onNull: null } },
        recaptured: 1,
        images: { $ifNull: ['$sr.best_images', null] },
        storeCode: { $ifNull: ['$sr.store_code', { $ifNull: ['$base.store_code', null] }] },
        // edited_by = dashboard user id (SDK edits leave it unset); time = updated_at once edited.
        editedBy: '$sr.edited_by',
        editedAt: { $cond: [{ $eq: ['$sr.edited', true] }, '$sr.updated_at', null] },
        mrp: textOrNull('$cur.mrp'),
        mfg: dmyDate(textOrNull('$cur.mfd')),
        exp: dmyDate(textOrNull('$cur.exp')),
        batch: scanBatch,
        ean: { $ifNull: ['$sr.ean', { $ifNull: ['$base.ean', null] }] },
        // Original values, flat → r.pred in toDto.
        pMrp: textOrNull('$sr.predicted.mrp'),
        pMfg: dmyDate(textOrNull('$sr.predicted.mfd')),
        pExp: dmyDate(textOrNull('$sr.predicted.exp')),
        pBatch: textOrNull('$sr.predicted.batch'),
        // Values after SDK edits only (before dashboard edits).
        sMrp: textOrNull('$sdk.mrp'),
        sMfg: dmyDate(textOrNull('$sdk.mfd')),
        sExp: dmyDate(textOrNull('$sdk.exp')),
        sBatch: textOrNull('$sdk.batch'),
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
        // Marked "Image invalid" by a person → out of edit stats + accuracy.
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
const VALUE_FILTERS = ['q', 'ean', 'batch', 'grnEdited', 'sdkEdited', 'grnUpdated', 'autoApproved', 'invalid', 'approved'];
const canGoLight = (f) => (f.status ?? 'all') === 'all' && !VALUE_FILTERS.some((k) => f[k]);

/** Light page: row ids in list order (newest first) straight from the created_at index. → { keys, total } ; limit Infinity = every id (prev/next). */
async function lightKeys(f, user, { skip = 0, limit = Infinity } = {}) {
  const scoped = await rowsMatch(user.id, f);
  if (!scoped) return { keys: [], total: 0 };
  const match = { ...scoped, ...dayMatch(f) };
  const find = (n) => {
    const cur = col('session_results').find(match, { projection: { _id: 1 } }).sort({ created_at: -1, _id: -1 }).allowDiskUse();
    return (n === Infinity ? cur : cur.skip(skip).limit(n)).toArray();
  };
  const [rows, total] = await Promise.all([find(limit), limit === Infinity ? null : col('session_results').countDocuments(match)]);
  return { keys: rows.map((r) => String(r._id)), total: total ?? rows.length };
}

/** Full rows for these row ids, in the same order. Ids that are not rows (retakes, old links) are left out. */
async function rowsByKeys(keys, tail = []) {
  const ids = toIds(keys);
  if (!ids.length) return [];
  const rows = await aggregateRows({ _id: { $in: ids } }, tail);
  const at = new Map(rows.map((r) => [r._id, r]));
  return keys.map((k) => at.get(String(k))).filter(Boolean);
}
const aggregateRows = (match, tail = []) => col('session_results').aggregate([...rowStages(match), ...tail], { allowDiskUse: true }).toArray();

/** session_results docs (rows or retakes) → doc id → row id. Retake without an earlier row → null. */
export async function rowKeysOf(docs) {
  const out = new Map(docs.filter((d) => !isRetake(d)).map((d) => [String(d._id), String(d._id)]));
  const takes = docs.filter(isRetake);
  const envs = [...new Set(takes.map((d) => d.env_id).filter((v) => v != null && String(v).trim() !== ''))];
  const byEnv = new Map();
  for (let i = 0; i < envs.length; i += 1000) {
    const rows = await col('session_results')
      .find({ env_id: { $in: envs.slice(i, i + 1000) }, ...ROWS_ONLY }, { projection: ROW_KEY_FIELDS })
      .toArray();
    for (const r of rows) (byEnv.get(r.env_id) ?? byEnv.set(r.env_id, []).get(r.env_id)).push(r);
  }
  for (const d of takes) {
    const base = baseOf(d, byEnv.get(d.env_id) ?? []);
    out.set(String(d._id), base ? String(base._id) : null);
  }
  return out;
}
/** Fields rowKeysOf needs on its docs. */
export const ROW_KEY_FIELDS = { env_id: 1, client_name: 1, created_at: 1, is_recapture: 1 };

/** Calendar "has captures" answers, 2 min (past days barely change; today's dot shows within 2 min). */
const DAYS_TTL_MS = 2 * 60_000;
const daysCache = new Map(); // key → { at, value: Promise }

function searchStage(q) {
  if (!q) return [];
  const re = new RegExp(escapeRe(q), 'i');
  return [{ $match: { $or: [{ batch: re }, { ean: re }, { _id: re }, { env: re }, { req: re }] } }];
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

/** Shared pipeline head: scoped rows + date + search + drill-down. null = nothing in scope. */
async function filteredRows(f, user) {
  const match = await rowsMatch(user.id, f);
  if (!match) return null;
  return [
    ...rowStages({ ...match, ...dayMatch(f) }),
    ...searchStage(f.q),
    ...drillStage(f),
    ...(f.grnEdited ? [{ $match: { grnEdited: true } }] : []),
    // Filters button.
    ...(f.sdkEdited ? [{ $match: { sdkEdited: true } }] : []),
    ...(f.grnUpdated ? [{ $match: { grnUpdated: true } }] : []),
    ...(f.autoApproved ? [{ $match: { autoApproved: true } }] : []),
    ...(f.invalid ? [{ $match: { invalid: true } }] : []),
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
  const images = imagesOf(r.images);
  const editedBy = r.editedBy != null ? (names?.get(String(r.editedBy)) ?? String(r.editedBy)) : null;
  const edited = !!iso(r.editedAt);
  const ref = images[0]?.url;
  return withOutsideEdit({
    id: r._id,
    // id = session_results _id. Env / request ids are only shown, never used as a key (they can repeat).
    envId: r.env != null ? String(r.env) : null,
    requestId: String(r.req ?? '').trim() || null,
    recaptured: !!r.recaptured,
    productName: ean ? `EAN ${ean}` : 'No EAN',
    ean,
    fileName: fileOf(ref),
    imageRef: ref || '',
    metadata: metaOf(r),
    status: r.status,
    version: edited ? 2 : 1,
    createdAt: ts,
    updatedAt: iso(r.editedAt)?.toISOString() ?? ts,
    updatedBy: editedBy ?? undefined,
    // Scan with SDK edit + dashboard edit → show both steps: model → SDK → dashboard (current).
    history:
      r.sdkEdited && r.dashEdited
        ? [
            { version: 0, metadata: metaOf({ mrp: r.pMrp, mfg: r.pMfg, exp: r.pExp, batch: r.pBatch }), editedBy: 'system', editedAt: ts },
            { version: 1, metadata: metaOf({ mrp: r.sMrp, mfg: r.sMfg, exp: r.sExp, batch: r.sBatch }), editedBy: STORE_USER, editedAt: ts },
          ]
        : [],
    // Split team owner (name); old / unassigned captures → null.
    assignedTo: r.assignee != null ? (names?.get(String(r.assignee)) ?? String(r.assignee)) : null,
    // Every best photo + the fields it shows.
    images,
    // Frames folder (signed + listed only on the detail route).
    ...(r.streamUrl ? { streamRef: String(r.streamUrl) } : {}),
    // Model = what our model read (predicted), before any edit.
    modelData: metaOf({ mrp: r.pMrp, mfg: r.pMfg, exp: r.pExp, batch: r.pBatch }),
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
  const names = rows.some((r) => r.editedBy != null || r.assignee != null || r.approvalRaw || r.invalid) ? await userNames() : null;
  return rows.map((r) => toDto(r, names));
}

/** Raw row by row id. null = not found. */
const getRaw = async (key) => (await rowsByKeys([key]))[0] ?? null;

/**
 * For the split team (repos/split.js): row key → { sdk, done }. sdk = same rule as the "SDK edited" filter.
 * done = someone already worked on it (approved, marked invalid or edited in the dashboard).
 */
export async function splitFacts(keys) {
  const out = new Map();
  for (let i = 0; i < keys.length; i += 500) {
    const part = keys.slice(i, i + 500);
    const rows = await rowsByKeys(part, [{ $project: { sdkEdited: 1, approved: 1, invalid: 1, dashEdited: 1, editedBy: 1 } }]);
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
  const s = await scope(userId);
  console.log(`[repo] open ${key}: row lookup ${t1 - t0}ms, access check ${Date.now() - t1}ms`);
  if (s.clientKeys && !s.clientKeys.has(clientKey(raw.client))) throw new HttpError(404, 'Document not found');
  // Split team member: capture owned by someone else → hidden.
  if (s.member && raw.assignee != null && String(raw.assignee) !== String(userId)) throw new HttpError(404, 'Document not found');
  return raw;
}

/** Edited captures only (dashboard history or outside edit) in scope + capture range + search → DTOs. */
async function editedRows({ from, to, client, q }, user) {
  const match = await rowsMatch(user.id, { client });
  if (!match) return [];
  const rows = await aggregateRows({ ...match, ...dayMatch({ from, to }) }, searchStage(q));
  return (await toDtos(rows)).filter((d) => d.history.length);
}

/** session_results docs → live events (retakes carry their row's id; retakes without a row are left out). */
async function liveDocs(docs) {
  const keys = await rowKeysOf(docs);
  return docs
    .filter((d) => keys.get(String(d._id)))
    .map((d) => ({
      id: String(d._id),
      env: d.env_id != null ? String(d.env_id) : '',
      key: keys.get(String(d._id)),
      client: `client:${clientKey(d.client_name)}`,
      ts: (iso(d.created_at) ?? d._id.getTimestamp()).toISOString(),
      ean: d.ean != null ? String(d.ean) : '',
      batch: blankText(d.predicted?.batch) ?? '',
    }));
}
const LIVE_PROJECTION = { ...ROW_KEY_FIELDS, ean: 1, 'predicted.batch': 1 };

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
 * Dashboard edit of a capture → its shown scan in session_results.
 * Fields changed vs what is shown now go into dashboard_edited_values in the scan's own text style.
 * edited_values stays SDK-only (never written here). Shown = predicted + SDK edits + dashboard edits (dashboard wins).
 * edited = true, edited_by = user id, updated_at = now.
 */
async function updateScan(id, latest, cur, metadata, user) {
  const sr = await col('session_results').findOne({ _id: latest._id });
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
  const res = await col('session_results').updateOne(
    { _id: sr._id, updated_at: sr.updated_at ?? null }, // optimistic lock
    { $set: { dashboard_edited_values: dashValues, edited: true, edited_by: user.id, updated_at: new Date() } },
  );
  if (!res.matchedCount) throw new HttpError(409, 'Capture changed meanwhile — reload and retry');
  return getRow(id);
}

/** Scan shown on a row (latest retake, else the row itself) = the session_results doc edits go to. */
const scanOf = (raw) => ({ _id: raw.scanId, client: clientKey(raw.client) });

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
const INVALID_MSG = 'Image is marked invalid — undo that first';
const NOT_APPROVED = { metadata_status: false, grn_status: false, typed_status: false };

/**
 * Approval of a new scan → session_results: metadata_status / grn_status + approval
 * (source metadata | grn | auto, who (null = automatic), when, final values, per field whether Model / GRN were right).
 */
async function writeApproval(scan, row, source, user, grnRaw) {
  const prev = await col('session_results').findOne({ _id: scan._id }, { projection: { 'approval.first_at': 1 } });
  await col('session_results').updateOne(
    { _id: scan._id },
    { $set: { ...STATUS_OF[source], approval: approvalDoc(row, source, user?.id ?? null, grnRaw, prev?.approval?.first_at) } },
  );
  scheduleAccuracy(scan.client);
  return getRow(row.id);
}

/**
 * Annotator submitted all 4 boxes → typed values are final (human check), approved right away.
 * source typed, by = annotator. metadata_status / grn_status = typed values equal that side on all fields
 * (metadata = values shown before the edit: model + SDK edits). typed_status = true either way.
 */
async function writeTyped(scan, row, before, user, grnRaw) {
  const prev = await col('session_results').findOne({ _id: scan._id }, { projection: { 'approval.first_at': 1 } });
  const status = {
    metadata_status: APPROVE_FIELDS.every((k) => sameVal(k, row.metadata[k], before[k])),
    grn_status: sameAsGrn(row.metadata, grnMeta(grnRaw)),
    typed_status: true,
  };
  await col('session_results').updateOne(
    { _id: scan._id },
    { $set: { ...status, approval: approvalDoc(row, 'typed', user.id, grnRaw, prev?.approval?.first_at) } },
  );
  scheduleAccuracy(scan.client);
  return getRow(row.id);
}

/** Values changed after approval → not approved any more (both statuses false, approval removed). */
async function clearApproval(scan) {
  const res = await col('session_results').updateOne(
    { _id: scan._id, $or: [{ metadata_status: true }, { grn_status: true }, { typed_status: true }, { approval: { $exists: true } }] },
    { $set: NOT_APPROVED, $unset: { approval: '' } },
  );
  if (res.modifiedCount) scheduleAccuracy(scan.client);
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
    await col('accuracy').createIndex({ client: 1, seq: 1 }, { unique: true });
    accIndexReady = true;
  }
  const match = await clientMatch((k) => k === client);
  // Whole history in 30-day windows (one query times out); only GRN-edited scans kept per window.
  const rows = match ? await rowsFor(match, {}, [{ $match: { grnEdited: true } }]) : [];
  const items = rows
    .filter((r) => r.grnEdited && isApprovedRow(r))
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
  if (ops.length) await col('accuracy').bulkWrite(ops, { ordered: false });
  await col('accuracy').deleteMany({ client, seq: { $gt: ops.length } });
  return { client, groups: ops.length, captures: items.length };
}

/** Rebuild that capture's client's accuracy docs a little later (many clicks / one upload → one rebuild). */
function scheduleAccuracy(client) {
  clearResults();
  // Paused with the other heavy extras: reads the client's whole history after every approve. Page uses accuracy_daily.
  if (!env.EXTRAS_ON || client == null) return;
  clearTimeout(accTimers.get(client));
  accTimers.set(
    client,
    setTimeout(() => {
      accTimers.delete(client);
      rebuildAccuracy(client).catch((e) => console.error('[accuracy] rebuild failed', client, e.message));
    }, ACC_DEBOUNCE_MS),
  );
}

/**
 * Auto approve after a GRN upload (or backfill): shown values = GRN on all 4 fields → both statuses (source auto).
 * Typed readings stay approved; their GRN match (grn_status + approval.grn) is re-checked against the new GRN.
 * Other person approvals stay as they are. An earlier auto approval that no longer matches is removed.
 * → { autoApproved, cleared, retyped }
 */
async function autoApproveRows(keys, { dry = false } = {}) {
  if (!keys.length) return { autoApproved: 0, cleared: 0, retyped: 0 };
  const rows = [];
  for (let i = 0; i < keys.length; i += 1000) rows.push(...(await rowsByKeys(keys.slice(i, i + 1000))));
  const ops = [];
  const touched = new Set(); // client keys
  let autoApproved = 0;
  let cleared = 0;
  let retyped = 0; // typed readings re-checked against new GRN
  for (const r of rows) {
    if (r.invalid) continue; // invalid image → never approved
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
        updateOne: { filter: { _id: r.scanId }, update: { $set: { grn_status: grnStatus, 'approval.grn': grnMarks } } },
      });
      retyped += 1;
      touched.add(clientKey(r.client));
      continue;
    }
    if (approvedNow && src !== 'auto') continue; // person approved → keep
    if (sameAsGrn(metadata, g)) {
      if (approvedNow) continue; // already auto approved with these values
      const row = { metadata, modelData: metaOf({ mrp: r.pMrp, mfg: r.pMfg, exp: r.pExp, batch: r.pBatch }) };
      ops.push({
        updateOne: {
          filter: { _id: r.scanId, is_invalid: { $ne: true } }, // marked invalid meanwhile → skip
          update: { $set: { ...STATUS_OF.auto, approval: approvalDoc(row, 'auto', null, r.grnRaw, r.approvalRaw?.first_at) } },
        },
      });
      autoApproved += 1;
      touched.add(clientKey(r.client));
    } else if (src === 'auto' || r.metaStatus || r.grnStatus || r.typedStatus) {
      ops.push({
        updateOne: {
          filter: { _id: r.scanId },
          update: { $set: NOT_APPROVED, $unset: { approval: '' } },
        },
      });
      cleared += 1;
      touched.add(clientKey(r.client));
    }
  }
  if (dry) return { autoApproved, cleared, retyped, dry: true };
  for (let i = 0; i < ops.length; i += 500) await col('session_results').bulkWrite(ops.slice(i, i + 500), { ordered: false });
  for (const c of touched) scheduleAccuracy(c);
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
  const [a] = await col('session_results')
    .find({ created_at: { $type: 'date' } }, { projection: { created_at: 1 } })
    .sort({ created_at: 1 })
    .limit(1)
    .toArray();
  const day = istDay(a?.created_at ?? new Date());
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

/** Rows over a date range. No range ("all dates") → one window at a time. `tail` runs after rowStages in each window. */
async function rowsFor(match, { from, to } = {}, tail = []) {
  if (from) return aggregateRows({ ...match, ...dayMatch({ from, to }) }, tail);
  const out = [];
  for (const range of await dayChunks()) for (const r of await aggregateRows({ ...match, ...dayMatch(range) }, tail)) out.push(r);
  return out;
}

/**
 * Indexes the dashboard queries lean on (date pre-filter, row lookups, scan join).
 * Safe to run every start: existing ones are a no-op. One failing (e.g. Cosmos limits) doesn't stop the rest.
 */
const INDEXES = [
  ['session_results', { created_at: -1, _id: -1 }], // lists: a day's captures, newest first
  ['session_results', { client_name: 1, created_at: -1, _id: -1 }], // same for one client
  ['session_results', { env_id: 1, created_at: 1 }], // retakes of a capture
  ['session_results', { request_id: 1 }], // GRN upload
  ['session_results', { assigned_to: 1, created_at: -1, _id: -1 }], // split team: one person's captures
  ['session_results', { assigned_day: 1 }],
  ['session_results', { assigned_at: 1 }],
  ['stats_daily', { day: 1 }],
  ['accuracy_daily', { day: 1 }],
  // neo_QA mobile app product data (qcrApp.products): store + capture day, optionally user.
  ['session_results', { store_id: 1, created_at: -1 }],
  // Azorte store report pages (qcrReport.products): sort created_at desc, _id desc with no in-memory sort.
  ['session_results', { store_id: 1, created_at: -1, _id: -1 }],
];
async function ensureIndexes() {
  for (const [name, keys] of INDEXES) {
    try {
      await col(name).createIndex(keys);
    } catch (e) {
      console.warn(`[repo] index ${name} ${JSON.stringify(keys)} skipped: ${e.message}`);
    }
  }
  console.log('[repo] indexes checked');
}

/** Newest capture time in scope. */
async function latestTsOf(match) {
  const [r] = await col('session_results')
    .find({ $and: [match, { created_at: { $type: 'date' } }] }, { projection: { created_at: 1 } })
    .sort({ created_at: -1, _id: -1 })
    .limit(1)
    .toArray();
  return r?.created_at ?? null;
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
const DAILY = 'stats_daily';
const DAILY_VER = 3; // 3 = rows from session_results; bump when computeEditStats output changes → old docs rebuilt
const DAY_MS = 24 * 60 * 60 * 1000;
const BUILT = '__built__'; // marker doc per day: { _id: `${day}|__built__`, built_at }

const zeroCounts = () => ({ batch: 0, mrp: 0, mfd: 0, expiry: 0, any: 0 });
const addCounts = (a, b) => {
  for (const k of Object.keys(a)) a[k] += b?.[k] ?? 0;
};

/** Sum stats results (computeEditStats shape, no detail rows) into one. */
function mergeStats(list) {
  const out = { total: 0, invalid: 0, changed: zeroCounts(), bySource: { dashboard: zeroCounts(), sdk: zeroCounts() }, byDay: [], annotators: [] };
  const days = new Map();
  const people = new Map();
  for (const s of list) {
    out.total += s.total;
    out.invalid += s.invalid ?? 0;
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

/** Count one past day for every client and save it. */
const building = new Map(); // day → Promise
function buildDay(day) {
  if (building.has(day)) return building.get(day);
  const job = (async () => {
    const rows = await aggregateRows(dayMatch({ from: day, to: day }));
    const dtos = await toDtos(rows);
    const byClient = new Map();
    rows.forEach((r, i) => {
      const c = clientKey(r.client);
      (byClient.get(c) ?? byClient.set(c, []).get(c)).push(dtos[i]);
    });
    const now = new Date();
    const docs = [...byClient].map(([client, list]) => {
      const { total, invalid, changed, bySource, byDay, annotators } = computeEditStats(list);
      return { _id: `${day}|${client}`, day, client, v: DAILY_VER, total, invalid, changed, bySource, byDay, annotators, built_at: now };
    });
    await col(DAILY).deleteMany({ day });
    try {
      await col(DAILY).insertMany([...docs, { _id: `${day}|${BUILT}`, day, client: BUILT, v: DAILY_VER, built_at: now }], { ordered: false });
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

/** Days never built (or built by an older version) → can't answer from saved data. */
async function missingDays(days, name = DAILY, ver = DAILY_VER) {
  const marks = await col(name).find({ _id: { $in: days.map((d) => `${d}|${BUILT}`) } }, { projection: { v: 1, day: 1 } }).toArray();
  const ok = new Set(marks.filter((m) => m.v === ver).map((m) => m.day));
  return days.filter((d) => !ok.has(d));
}

/** Days needing a (re)build: missing, old version, or too old for how recent the day is. */
async function staleDays(days, name = DAILY, ver = DAILY_VER) {
  const marks = await col(name).find({ _id: { $in: days.map((d) => `${d}|${BUILT}`) } }, { projection: { v: 1, day: 1, built_at: 1 } }).toArray();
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

/** Saved days after a write on these captures: drop their days → rebuilt on next ask. keys = row keys. */
async function dropDaysOf(keys) {
  const docs = await col('session_results').find({ _id: { $in: toIds(keys) } }, { projection: { created_at: 1 } }).toArray();
  const days = new Set(docs.filter((d) => d.created_at instanceof Date).map((d) => istDay(d.created_at)));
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
    const match = await rowsMatch(user.id, { client });
    if (match) parts.push(computeEditStats(await toDtos(await aggregateRows({ ...match, ...dayMatch({ from: today, to: today }) }))));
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
const ACC_DAILY = 'accuracy_daily';
const ACC_DAILY_VER = 3; // 3 = rows from session_results; bump when accEntry / accuracyItem shape changes → old docs rebuilt
const ACC_PART = 500;
/** Only rows the Accuracy page can use (GRN uploaded / GRN edited / auto approved new scans). */
const ACC_TAIL = [{ $match: { $or: [{ grnUpdated: true }, { grnEdited: true }, { autoApproved: true }] } }];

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
    const rows = await aggregateRows(dayMatch({ from: day, to: day }), ACC_TAIL);
    const byClient = new Map();
    for (const r of rows) {
      const c = clientKey(r.client);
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
    const match = await rowsMatch(user.id, { client });
    if (match) {
      const rows = await aggregateRows({ ...match, ...dayMatch({ from: today, to: today }) }, ACC_TAIL);
      for (const r of rows) entries.push(accEntry(r, clientKey(r.client)));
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
    console.log(`[repo] mongo — db "${db.databaseName}"`);
    ensureIndexes(); // background: never blocks startup
    if (env.EXTRAS_ON) warmDaily(); // saved daily stats, whole history (background). Paused by default.

  },
  async close() {
    await client?.close();
  },

  /**
   * Live captures (services/live.js). Reads session_results by _id (default index).
   * ObjectId _id carries insert time → "everything inserted after T" = _id > ObjectId(T).
   */
  live: {
    /** Recent scans: _id inserted at/after `sinceMs` (overlap handled by caller). */
    async since(sinceMs, limit = 1000) {
      const docs = await col('session_results')
        .find({ _id: { $gte: ObjectId.createFromTime(Math.floor(sinceMs / 1000)) } }, { projection: LIVE_PROJECTION })
        .sort({ _id: 1 })
        .limit(limit)
        .toArray();
      return liveDocs(docs);
    },

    /**
     * Captures that waited for the SDK edit and then got an owner (or were swapped) since `sinceMs`
     * → events for that owner only (`to`).
     */
    async assignedSince(sinceMs) {
      const docs = await col('session_results')
        .find(
          { assigned_at: { $gte: new Date(sinceMs) }, assigned_by: 'auto' },
          { projection: { ...LIVE_PROJECTION, assigned_to: 1, assigned_at: 1 } },
        )
        .limit(1000)
        .toArray();
      const late = new Map(docs.filter((d) => d.assigned_at - d._id.getTimestamp() > 90_000).map((d) => [String(d._id), String(d.assigned_to)]));
      return (await liveDocs(docs)).filter((e) => late.has(e.id)).map((e) => ({ ...e, to: late.get(e.id) }));
    },

    /**
     * Value fingerprints of scans inserted since `sinceMs`, newest first (by _id → default index).
     * Compared tick to tick → edits by any app (SDK, this dashboard).
     */
    async prints(sinceMs, limit) {
      const docs = await col('session_results')
        .find(
          { _id: { $gte: ObjectId.createFromTime(Math.floor(sinceMs / 1000)) } },
          { projection: { ...ROW_KEY_FIELDS, predicted: 1, edited_values: 1, dashboard_edited_values: 1, edited_by: 1, updated_at: 1 } },
        )
        .sort({ _id: -1 })
        .limit(limit)
        .toArray();
      const keys = await rowKeysOf(docs);
      return docs
        .filter((d) => keys.get(String(d._id)))
        .map((d) => ({
          id: String(d._id),
          env: d.env_id != null ? String(d.env_id) : '',
          key: keys.get(String(d._id)),
          client: `client:${clientKey(d.client_name)}`,
          hash: JSON.stringify([d.predicted, d.edited_values, d.dashboard_edited_values, d.edited_by, d.updated_at]),
        }));
    },

    /** New captures announced → store scope caches (env id lists) are stale; lists must include the new ids. */
    onAnnounced() {
      refreshAccess();
    },

    /** Events this user may see (same client scope as lists). Throws 401 if account inactive. */
    async visibleTo(user, events) {
      const { clientKeys, member } = await scope(user.id);
      // Split team: own captures + shared (unassigned) ones. New capture without an owner yet (ts = capture event,
      // not an edit) → told later (`to`).
      if (member) {
        const me = String(user.id);
        const docs = events.length
          ? await col('session_results').find({ _id: { $in: toIds(events.map((e) => e.key)) } }, { projection: { assigned_to: 1 } }).toArray()
          : [];
        const owner = new Map(docs.map((d) => [String(d._id), d.assigned_to != null ? String(d.assigned_to) : null]));
        return events.filter((e) => (e.to ? e.to === me : owner.get(e.key) === me || (owner.get(e.key) === null && !e.ts)));
      }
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
        .project({ id: 1, name: 1, email: 1, password: 1, status: 1, role: 1, must_change_password: 1, failed_login_count: 1, locked_until: 1 })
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
        mustChangePassword: u.must_change_password === true,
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

    /** User sets own password → clears the "change on first login" flag. */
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
      const [res] = await col('session_results')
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
     * Calendar: which IST days in [from, to] have captures + latest day with data.
     */
    async dayCountsRaw({ from, to, ...f }, user) {
      const match = await rowsMatch(user.id, f);
      if (!match) return { days: [], latest: null };
      const { member } = await scope(user.id);
      const [days, latestAny, latestMine] = await Promise.all([
        col('session_results')
          .aggregate(
            [
              { $match: { ...match, ...dayMatch({ from, to }) } },
              { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: { $add: ['$created_at', IST_OFFSET_MS] } } }, count: { $sum: 1 } } },
              { $sort: { _id: 1 } },
            ],
            { allowDiskUse: true },
          )
          .toArray(),
        latestTsOf(match),
        // Split team member: open on the latest day with captures assigned to THEM (not shared ones).
        member ? latestTsOf({ ...match, assigned_to: String(user.id) }) : null,
      ]);
      const latest = latestMine ?? latestAny;
      return { days: days.map((d) => ({ date: d._id, count: d.count })), latest: latest ? istDay(latest) : null };
    },

    /** Dropdown options within user scope. noClient = captures without client exist (super admin only). */
    async filterOptions(user) {
      const s = await scope(user.id);
      const keys = [...new Set((await clientNames()).map(clientKey))].filter((k) => k && (!s.clientKeys || s.clientKeys.has(k)));
      const noClient = s.clientKeys ? null : await col('session_results').findOne({ client_name: { $in: [null, ''] }, ...ROWS_ONLY }, { projection: { _id: 1 } });
      return { clients: keys.sort((x, y) => x.localeCompare(y)), noClient: !!noClient };
    },

    /** Grouped list. by = 'ean' (with batch count) | 'batch' (usually inside f.ean). */
    async groups(by, f, user) {
      const { page, pageSize, status } = f;
      const counts = emptyCounts();
      const head = await filteredRows(f, user);
      if (!head) return { items: [], total: 0, counts };
      const field = by === 'ean' ? '$ean' : '$batch';
      const [res] = await col('session_results')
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
      const match = await rowsMatch(user.id, { client });
      if (!match) return computeEditStats([], { detail });
      const rows = await aggregateRows({ ...match, ...dayMatch({ from, to }) });
      // Every row counts (same total as the table) except images marked invalid.
      const stats = computeEditStats(await toDtos(rows), { detail });
      if (detail && stats.rows?.length) addScanTimings(stats.rows, rows);
      return stats;
    },

    /** Accuracy page: approved new scans in [from, to] → Model / GRN vs approved values (lib/accuracy.js). */
    async accuracyRaw({ from, to, client, view = 'edited' }, user) {
      const fast = await accuracyFromDaily({ from, to, client, view }, user);
      if (fast) return fast;
      const all = view === 'all';
      const match = await rowsMatch(user.id, { client });
      if (!match) return { ...computeAccuracy([], { total: 0 }), view: all ? 'all' : 'edited', autoSkipped: 0, autoIncluded: 0 };
      const rows = await rowsFor(match, { from, to }, ACC_TAIL);
      // edited = GRN-edited captures only (2026-11-28). all = every GRN-uploaded capture, auto approved included (2026-12-03).
      const inView = rows.filter((r) => (all ? r.grnUpdated : r.grnEdited));
      const pool = inView.filter((r) => !r.invalid); // image marked invalid → not scored
      const approved = pool.filter(isApprovedRow);
      const names = approved.length ? await userNames() : null;
      // Auto approved, operator changed nothing → scan = GRN on all fields, nothing to score; count only.
      const autoSkipped = all ? 0 : rows.filter((r) => !r.grnEdited && r.autoApproved && isApprovedRow(r)).length;
      const autoIncluded = all ? approved.filter((r) => r.autoApproved).length : 0;
      return {
        ...computeAccuracy(approved.map((r) => accuracyItem(r, clientKey(r.client), names)), { total: pool.length }),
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
      const rows = await col('session_results')
        .aggregate([...head, ...(grnUpdated ? [{ $match: { grnUpdated: true } }] : []), { $sort: { ts: 1, _id: 1 } }], { allowDiskUse: true })
        .toArray();
      return rows.map((r) => {
        const captured = metaOf({ mrp: r.pMrp, mfg: r.pMfg, exp: r.pExp, batch: r.pBatch });
        const sdk = metaOf({ mrp: r.sMrp, mfg: r.sMfg, exp: r.sExp, batch: r.sBatch });
        const photo = imagesOf(r.images)[0]?.url;
        return {
          id: String(r._id),
          requestId: String(r.req ?? '').trim() || null, // Reliance sends " " when it has no request id
          storeCode: r.storeCode ? String(r.storeCode) : null,
          capturedAt: iso(r.ts)?.toISOString() ?? null,
          photo: photo || null,
          stream: r.streamUrl ? String(r.streamUrl) : null, // video only → a frame is used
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
        const res = await col('session_results')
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
      const rows = await col('session_results')
        .aggregate(
          [
            ...head,
            ...(status === 'all' ? [] : [{ $match: { status } }]),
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
      if (cur.invalid) throw new HttpError(409, INVALID_MSG);
      const sr = await col('session_results').findOne({ _id: scan._id }, { projection: { grn: 1 } });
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
     * "Image invalid" (bad photo / not for this project) → session_results.is_invalid + who / when / optional reason,
     * approval removed. Left out of edit stats + accuracy, never auto approved. invalid false → fields removed again
     * (values = GRN → auto approved like any other capture).
     */
    async setInvalid(id, { invalid, reason }, user) {
      clearResults();
      const raw = await accessibleRaw(user.id, id);
      const scan = scanOf(raw);
      if (invalid) {
        await col('session_results').updateOne(
          { _id: scan._id },
          {
            $set: { is_invalid: true, invalid_by: user.id, invalid_at: new Date(), ...(reason ? { invalid_reason: reason } : {}) },
            ...(reason ? {} : { $unset: { invalid_reason: '' } }),
          },
        );
        await clearApproval(scan);
      } else {
        await col('session_results').updateOne(
          { _id: scan._id },
          { $unset: { is_invalid: '', invalid_reason: '', invalid_by: '', invalid_at: '' } },
        );
        await autoApproveRows([id]);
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
      const sr = await col('session_results').findOne({ _id: scan._id }, { projection: { grn: 1 } });
      const row = diffFields(cur.metadata, metadata).length ? await updateScan(id, scan, cur, metadata, user) : cur;
      return writeTyped(scan, row, cur.metadata, user, sr?.grn);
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
     * For each request_id finds its latest scan (retake first), then the row it belongs to → GRN goes to the scan
     * that row shows (what the page and approvals use). Retake without a row → skipped. Idempotent on re-upload.
     */
    async upsertGrnData(records, { storeCode = null } = {}) {
      clearResults();
      if (!records.length) return { inserted: 0, updated: 0, skipped: 0 };

      const recordByReqId = new Map(records.map((r) => [r.request_id, r]));
      const time = (d) => iso(d.created_at)?.getTime() ?? 0;
      const better = (a, b) => (isRetake(a) !== isRetake(b) ? isRetake(a) : time(a) > time(b));
      const byRequest = new Map(); // request_id → its scan
      const ids = [...recordByReqId.keys()];
      for (let i = 0; i < ids.length; i += 1000) {
        const docs = await col('session_results')
          .find({ request_id: { $in: ids.slice(i, i + 1000) } }, { projection: { ...ROW_KEY_FIELDS, request_id: 1 } })
          .toArray();
        for (const d of docs) {
          const k = String(d.request_id);
          if (!byRequest.has(k) || better(d, byRequest.get(k))) byRequest.set(k, d);
        }
      }
      const rowOf = await rowKeysOf([...byRequest.values()]);
      // Row → GRN record. Two requests of one row → the later scan's GRN wins.
      const targets = new Map();
      for (const [reqId, doc] of byRequest) {
        const key = rowOf.get(String(doc._id));
        const cur = targets.get(key);
        if (key && (!cur || better(doc, cur.doc))) targets.set(key, { doc, record: recordByReqId.get(reqId) });
      }
      const keys = [...targets.keys()];
      for (let i = 0; i < keys.length; i += 1000) {
        for (const r of await rowsByKeys(keys.slice(i, i + 1000), [{ $project: { scanId: 1, ts: 1 } }])) Object.assign(targets.get(r._id), { scanId: r.scanId, ts: r.ts });
      }
      for (const [k, t] of targets) if (!t.scanId) targets.delete(k);
      if (!targets.size) return { inserted: 0, updated: 0, skipped: records.length };

      const now = new Date();
      const dayCounts = new Map(); // IST capture day → captures that got GRN
      const ops = [];
      for (const { scanId, ts: t, record } of targets.values()) {
        const day = t instanceof Date && !Number.isNaN(t.getTime()) ? istDay(t) : 'unknown';
        dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
        const { request_id, ...grnFields } = record;
        ops.push({
          updateOne: {
            filter: { _id: scanId },
            // store_code from the file name; never cleared when a later file has none.
            update: { $set: { grn: { ...grnFields, uploaded_at: now }, ...(storeCode ? { store_code: storeCode } : {}) } },
          },
        });
      }

      const result = await col('session_results').bulkWrite(ops, { ordered: false });
      // Values = GRN on all fields → approved automatically.
      const { autoApproved } = await autoApproveRows([...targets.keys()]);
      return {
        inserted: 0,
        updated: result.modifiedCount,
        skipped: records.length - targets.size,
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
      clearResults();
      const withGrnDocs = await col('session_results').find({ grn: { $exists: true } }, { projection: ROW_KEY_FIELDS }).toArray();
      const keys = [...new Set((await rowKeysOf(withGrnDocs)).values())].filter(Boolean);
      if (dry) {
        const oldCount = await col('session_results').countDocuments({ approval: { $exists: true }, metadata_status: { $exists: false } });
        return { converted: oldCount, ...(await autoApproveRows(keys, { dry: true })) };
      }
      const old = await col('session_results')
        .find({ approval: { $exists: true }, metadata_status: { $exists: false } }, { projection: { 'approval.source': 1, 'approval.at': 1 } })
        .toArray();
      for (const d of old) {
        const st = d.approval?.source === 'grn' ? STATUS_OF.grn : STATUS_OF.metadata;
        await col('session_results').updateOne(
          { _id: d._id },
          { $set: { ...st, 'approval.source': d.approval?.source === 'grn' ? 'grn' : 'metadata', 'approval.first_at': d.approval?.at ?? new Date() } },
        );
      }
      const auto = await autoApproveRows(keys);
      const clients = [...new Set((await clientNames()).map(clientKey))];
      const rebuilt = [];
      for (const c of clients) rebuilt.push(await rebuildAccuracy(c));
      return { converted: old.length, ...auto, accuracy: rebuilt.filter((r) => r.groups) };
    },
  },
};


// Writes → clear cached stats/accuracy again once done (a stats call that ran during the write may have cached old numbers),
// and drop saved daily stats + daily accuracy they touch (edit / approve → that capture's day; GRN upload / backfill → every day).
for (const name of ['approve', 'update', 'setInvalid', 'upsertGrnData', 'backfillApprovals']) {
  const home = mongoRepo.documents[name] ? mongoRepo.documents : mongoRepo.sessionResults;
  const fn = home[name];
  home[name] = async function (...args) {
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

/**
 * Split team (Mongo only): NHQ picks members; NEW captures are divided equally among them, per IST day.
 * SDK edited and normal captures are two piles, each divided equally (2026-12-19).
 *
 *   users:    split_team: true, split_joined_at: Date
 *   metadata: assigned_to (user id), assigned_day ('YYYY-MM-DD' IST of capture), assigned_at, assigned_by ('auto' | NHQ id),
 *             assigned_sdk (true = counted as SDK edited; missing = assigned before 2026-12-19)
 *
 * - Unit = REQUEST (request_id; old docs without one → env_id), same as list rows (2026-12-04).
 *   All docs of a request get the same owner; counts = distinct requests.
 * - "New" = request whose FIRST metadata doc was inserted after the team started
 *   (start = earliest split_joined_at). Older captures are never assigned → every member sees them.
 * - Assigner runs always (not only while browsers poll): every 30s + right before live announces.
 *   Recapture of an assigned capture → same owner. New capture → waits 2 min (SDK edits land in 30–60s; hidden from
 *   members meanwhile, see memberStage in mongo.js) → member with fewest of its kind (SDK edited / normal) that day.
 * - SDK edit later than that → catchLateEdits(): swapped with a normal capture if the piles got uneven.
 *   Finished work (approved / dashboard-edited) never moves.
 * - Writes are conditional (assigned_to missing) → never overwrites, safe with several backend copies.
 * - Members see: unassigned (old) captures of every client + captures assigned to them (repos/mongo.js scope()).
 * - Backup data (PD in source.js): unit = env_id, fields inside dashboard_edited, NO automatic assigning
 *   (all of it is older than the team's work → it'd go out in one go). NHQ divides it with "Balance past days".
 */
import os from 'node:os';
import { ObjectId } from 'mongodb';
import { HttpError } from '../lib/httpError.js';
import { istDay, istWindow } from '../lib/istDay.js';
import { balanceDay } from '../lib/splitBalance.js';
import { isSuperAdmin, roleKey } from '../lib/permissions.js';
import { clearAccessCache, getDb, refreshAccess, splitFacts } from './mongo.js';
import { PD, SCANS, dash, dashed, flat } from './source.js';

const TICK_MS = 30_000; // same pace as live updates (live also runs it right before announcing)
const OVERLAP_MS = 120_000;
const WAIT_MS = 120_000; // new capture waits this long for its SDK edit
const LATE_MS = 24 * 60 * 60_000; // SDK edits on captures older than this: not looked at any more
const BATCH = 5000;
// Team re-read from DB this often: other backend copies may have changed it (each copy has its own memory).
const TEAM_TTL_MS = 60_000;

const col = (n) => getDb().collection(n);

/** Unit key of a metadata doc: request_id when set, else env_id (same as list rows). */
const keyOf = (d) => (!PD && d.request_id != null && d.request_id !== '' ? String(d.request_id) : d.env_id);
/** Same key inside an aggregation. */
const KEY_EXPR = PD ? '$env_id' : { $cond: [{ $in: [{ $ifNull: ['$request_id', ''] }, ['']] }, '$env_id', { $toString: '$request_id' }] };
/** Docs of these unit keys (request ids or, for old docs, env ids). */
const byKeys = (keys) =>
  PD ? { env_id: { $in: keys } } : { $or: [{ request_id: { $in: keys } }, { env_id: { $in: keys }, request_id: { $in: [null, ''] } }] };
/** Docs of one unit. */
const byKey = (k, d) => (PD ? { env_id: k } : d?.request_id != null && d.request_id !== '' ? { request_id: d.request_id } : { env_id: k, request_id: { $in: [null, ''] } });

let team = null; // { members: [{ id, active, joinedAt }], startId: ObjectId | null }
let counts = new Map(); // day → Map<userId, { sdk, normal, total }>
let bookmark = 0; // newest insert time handled (ms)
let timer = null;
let running = null; // in-flight assign() promise (serialised)
const skipped = new Set(); // env ids of OLD captures seen with new docs (recaptures) → not assigned
const lateSeen = new Map(); // unit key → edited_values already looked at (catchLateEdits)
let failures = 0;
// Last assigner run on THIS backend copy (shown in the Split team tab).
const status = { server: os.hostname(), bootAt: new Date(), lastRunAt: null, lastError: null, members: 0, found: 0, assigned: 0, keptShared: 0, waiting: 0, today: { found: 0, assigned: 0, keptShared: 0 } };

// ── Team ─────────────────────────────────────────────────────────────────
async function loadTeam() {
  const docs = await col('users')
    .find({ split_team: true }, { projection: { _id: 0, id: 1, status: 1, role: 1, split_joined_at: 1 } })
    .toArray();
  const members = docs
    .filter((u) => u.id && !isSuperAdmin(roleKey(u.role)))
    .map((u) => ({ id: String(u.id), active: u.status !== false, joinedAt: u.split_joined_at ? new Date(u.split_joined_at) : new Date() }));
  const start = members.length ? Math.min(...members.map((m) => m.joinedAt.getTime())) : null;
  team = { at: Date.now(), key: members.map((m) => `${m.id}:${m.active}`).sort().join(','), members, startId: start ? ObjectId.createFromTime(Math.floor(start / 1000)) : null };
  status.members = members.filter((m) => m.active).length;
  return team;
}
const getTeam = async () => team ?? loadTeam();

/** Is this user on the split team? (scope() calls this per user, cached with the team.) */
export async function isMember(userId) {
  return (await getTeam()).members.some((m) => m.id === userId);
}

/** Requests per member for one IST day → { sdk, normal, total }. */
async function countDay(day) {
  const rows = await col(SCANS)
    .aggregate([
      { $match: dashed({ assigned_day: day, assigned_to: { $exists: true } }) },
      { $group: { _id: { a: `$${dash('assigned_to')}`, e: KEY_EXPR }, sdk: { $max: { $cond: [{ $eq: [`$${dash('assigned_sdk')}`, true] }, 1, 0] } } } },
      { $group: { _id: '$_id.a', n: { $sum: 1 }, sdk: { $sum: '$sdk' } } },
    ])
    .toArray();
  return new Map(rows.map((r) => [String(r._id), { sdk: r.sdk, normal: r.n - r.sdk, total: r.n }]));
}
const NONE = { sdk: 0, normal: 0, total: 0 };
async function dayCounts(day) {
  if (!counts.has(day)) counts.set(day, await countDay(day));
  return counts.get(day);
}

// ── Assigner ─────────────────────────────────────────────────────────────
const timeOf = (d) => {
  const t = d.started_at ?? d.timestamp;
  const date = t ? new Date(t) : null;
  return date && !Number.isNaN(date.getTime()) ? date : d._id.getTimestamp();
};

/** Member with fewest of this kind that day; tie → fewest in total. */
async function pick(day, members, kind) {
  const c = await dayCounts(day);
  const of = (m) => c.get(m.id) ?? NONE;
  let best = null;
  for (const m of members) {
    if (!best || of(m)[kind] < of(best)[kind] || (of(m)[kind] === of(best)[kind] && of(m).total < of(best).total)) best = m;
  }
  return best;
}

/** One pass: unassigned docs inserted since `fromMs` (or since team start). Returns envs assigned. */
async function assignPass(fromMs) {
  const { members, startId } = await getTeam();
  const active = members.filter((m) => m.active);
  if (!startId || !active.length) return 0;
  const from = fromMs ? ObjectId.createFromTime(Math.floor(fromMs / 1000)) : startId;
  const lower = from.getTimestamp() > startId.getTimestamp() ? from : startId;
  const docs = await col(SCANS)
    .find(
      { _id: { $gte: lower }, assigned_to: { $exists: false }, env_id: { $type: 'string' } },
      { projection: { env_id: 1, request_id: 1, started_at: 1, timestamp: 1 } },
    )
    .sort({ _id: 1 })
    .limit(BATCH)
    .toArray();
  // First doc per request (insert order) → capture time / day.
  const envs = new Map(); // unit key → first doc
  const newest = new Map(); // unit key → newest insert time
  for (const d of docs) {
    const k = keyOf(d);
    const at = d._id.getTimestamp().getTime();
    bookmark = Math.max(bookmark, at);
    if (skipped.has(k)) continue;
    if (!envs.has(k)) envs.set(k, d);
    newest.set(k, Math.max(newest.get(k) ?? 0, at));
  }
  status.waiting = 0;
  if (!envs.size) return 0;
  const ids = [...envs.keys()];
  const [owned, old] = await Promise.all([
    col(SCANS)
      .find({ ...byKeys(ids), assigned_to: { $exists: true } }, { projection: { _id: 0, env_id: 1, request_id: 1, assigned_to: 1, assigned_day: 1, assigned_sdk: 1 } })
      .toArray(),
    col(SCANS).find({ ...byKeys(ids), _id: { $lt: startId } }, { projection: { _id: 0, env_id: 1, request_id: 1 } }).toArray(),
  ]);
  const ownerOf = new Map(owned.map((o) => [keyOf(o), o]));
  const oldSet = new Set(old.map(keyOf));
  // Nobody's yet and just arrived → wait for a possible SDK edit; next ticks must still see it.
  for (const k of [...envs.keys()]) {
    if (ownerOf.has(k) || oldSet.has(k) || Date.now() - newest.get(k) >= WAIT_MS) continue;
    bookmark = Math.min(bookmark, envs.get(k)._id.getTimestamp().getTime());
    envs.delete(k);
    status.waiting += 1;
  }
  status.found += envs.size;
  const facts = await splitFacts([...envs.keys()].filter((k) => !ownerOf.has(k) && !oldSet.has(k)));
  const now = new Date();
  let n = 0;
  for (const [env, d] of envs) {
    const prev = ownerOf.get(env); // owner first: old requests NHQ divided (divideDays) keep their owner
    if (!prev && oldSet.has(env)) {
      skipped.add(env); // request began before the team → stays shared
      status.keptShared += 1;
      continue;
    }
    let to;
    let day;
    let fresh = false;
    let sdk;
    if (prev) {
      sdk = prev.assigned_sdk;
      to = String(prev.assigned_to); // retake → same owner
      day = prev.assigned_day ?? istDay(timeOf(d));
    } else {
      day = istDay(timeOf(d));
      sdk = !!facts.get(env)?.sdk;
      to = (await pick(day, active, sdk ? 'sdk' : 'normal'))?.id;
      fresh = true;
    }
    if (!to) continue;
    const res = await col(SCANS).updateMany(
      { ...byKey(env, d), assigned_to: { $exists: false } },
      { $set: { assigned_to: to, assigned_day: day, assigned_at: now, assigned_by: 'auto', ...(sdk === undefined ? {} : { assigned_sdk: sdk }) } },
    );
    if (fresh && res.modifiedCount) {
      const c = await dayCounts(day);
      const cur = c.get(to) ?? NONE;
      const kind = sdk ? 'sdk' : 'normal';
      c.set(to, { ...cur, [kind]: cur[kind] + 1, total: cur.total + 1 });
    }
    n += 1;
  }
  status.assigned += n;
  if (skipped.size > 50_000) skipped.clear();
  if (n) refreshAccess(); // only new owners added → light refresh, not a full re-read
  return n;
}

/**
 * SDK edits that landed after the capture got its owner (last 24h): mark it SDK edited and, when its owner now has
 * 2+ more SDK edited captures than someone else that day, swap it with one of that person's normal captures.
 * Captures assigned before this feature (no assigned_sdk) are only marked; the "Balance past days" button moves those.
 */
async function catchLateEdits() {
  const { members } = await getTeam();
  const active = members.filter((m) => m.active);
  if (!active.length) return;
  const edits = await col('session_results')
    .find(
      { _id: { $gte: ObjectId.createFromTime(Math.floor((Date.now() - LATE_MS) / 1000)) }, edited_values: { $type: 'object', $ne: {} } },
      { projection: { env_id: 1, request_id: 1, edited_values: 1 } },
    )
    .toArray();
  const fresh = new Map(); // unit key → edited_values text
  for (const e of edits) {
    const k = keyOf(e);
    const text = JSON.stringify(e.edited_values);
    if (k && lateSeen.get(k) !== text) fresh.set(k, text);
  }
  if (!fresh.size) return;
  const keys = [...fresh.keys()];
  const docs = [];
  for (let i = 0; i < keys.length; i += 1000) {
    docs.push(
      ...(await col(SCANS)
        .find(
          { ...byKeys(keys.slice(i, i + 1000)), assigned_to: { $exists: true } },
          { projection: { env_id: 1, request_id: 1, assigned_to: 1, assigned_day: 1, assigned_sdk: 1 } },
        )
        .toArray()),
    );
  }
  const owned = new Map(docs.map((d) => [keyOf(d), d])); // no owner yet → the assigner counts it right itself
  const todo = [...owned].filter(([, d]) => d.assigned_sdk !== true).map(([k]) => k);
  const facts = await splitFacts(todo);
  let moved = false;
  for (const k of todo) {
    const f = facts.get(k);
    if (!f?.sdk) continue;
    const d = owned.get(k);
    // Conditional on the old mark → with several backend copies only one does the swap.
    const res = await col(SCANS).updateMany(
      { ...byKey(k, d), assigned_to: d.assigned_to, assigned_sdk: d.assigned_sdk === false ? false : { $exists: false } },
      { $set: { assigned_sdk: true } },
    );
    if (!res.modifiedCount) continue;
    counts.delete(d.assigned_day);
    if (d.assigned_sdk === false && !f.done && (await swapLate(k, d, active))) moved = true;
  }
  for (const [k, text] of fresh) if (owned.has(k)) lateSeen.set(k, text);
  if (lateSeen.size > 50_000) lateSeen.clear();
  if (moved) clearAccessCache(); // owners changed → full re-read
}

async function swapLate(key, d, active) {
  const from = String(d.assigned_to);
  const day = d.assigned_day;
  const c = await countDay(day);
  const to = active.filter((m) => m.id !== from).sort((a, b) => (c.get(a.id) ?? NONE).sdk - (c.get(b.id) ?? NONE).sdk)[0]?.id;
  if (!to || (c.get(from) ?? NONE).sdk - (c.get(to) ?? NONE).sdk < 2) return false;
  // Newest untouched normal capture of the other person goes back (least likely being worked on).
  const theirs = await col(SCANS)
    .find({ assigned_day: day, assigned_to: to, assigned_sdk: false }, { projection: { env_id: 1, request_id: 1 } })
    .sort({ _id: -1 })
    .limit(50)
    .toArray();
  const facts = await splitFacts([...new Set(theirs.map(keyOf))]);
  const back = theirs.find((x) => {
    const f = facts.get(keyOf(x));
    return f && !f.done && !f.sdk;
  });
  if (!back && active.some((m) => m.id === from)) return false; // nothing to give back → later captures even it out
  const set = (owner) => ({ $set: { assigned_to: owner, assigned_at: new Date(), assigned_by: 'auto' } });
  const res = await col(SCANS).updateMany({ ...byKey(key, d), assigned_to: from }, set(to));
  if (res.modifiedCount && back) await col(SCANS).updateMany({ ...byKey(keyOf(back), back), assigned_to: to }, set(from));
  counts.delete(day);
  return res.modifiedCount > 0;
}

/** Assign everything pending now (serialised). Live poller awaits this before announcing. */
export function assignNow() {
  if (PD) return Promise.resolve(0); // backup data: only by hand (Balance past days / Move)
  running ??= (async () => {
    try {
      // Re-read team now and then (changed on another backend copy?) → if it changed: recount + full sweep.
      if (!team || Date.now() - team.at > TEAM_TTL_MS) {
        const before = team?.key;
        await loadTeam();
        if (before !== undefined && before !== team.key) {
          bookmark = 0;
          skipped.clear();
          clearAccessCache();
        }
        counts = new Map(); // other copies may have assigned too
      }
      status.lastRunAt = new Date();
      // Running totals for today's IST day (shown in the Split team tab).
      const day = istDay(new Date());
      if (status.today.day !== day) status.today = { day, found: 0, assigned: 0, keptShared: 0 };
      const before = { found: status.found, assigned: status.assigned, keptShared: status.keptShared };
      try {
        return await runPasses();
      } finally {
        status.today.found += status.found - before.found;
        status.today.assigned += status.assigned - before.assigned;
        status.today.keptShared += status.keptShared - before.keptShared;
      }
    } finally {
      running = null;
    }
  })();
  return running;
}

async function runPasses() {
  if (!team.startId) return 0;
  // First run (boot / team change): full sweep from team start; then only recent docs.
  const full = !bookmark;
  let total = 0;
  for (let i = 0; i < 20; i++) {
    const n = await assignPass(full ? 0 : bookmark - OVERLAP_MS);
    total += n;
    if (!full || n === 0) break;
  }
  if (full && !bookmark) bookmark = Date.now();
  await catchLateEdits();
  failures = 0;
  status.lastError = null;
  return total;
}

async function tick() {
  timer = null;
  try {
    await assignNow();
  } catch (e) {
    failures = Math.min(failures + 1, 4);
    status.lastError = { at: new Date(), message: String(e.message).slice(0, 300) };
    console.warn(`[split] assign failed (${failures}): ${e.message}`);
  }
  timer = setTimeout(tick, TICK_MS * 2 ** Math.min(failures, 3));
}

/** Boot: index + start the always-on assigner. */
export async function startAssigner() {
  if (PD) return console.log('[split] backup data: automatic assigning off');
  try {
    await col(SCANS).createIndex({ assigned_to: 1 });
  } catch (e) {
    console.warn(`[split] index: ${e.message}`);
  }
  if (!timer) timer = setTimeout(tick, 0);
}
export function stopAssigner() {
  if (timer) clearTimeout(timer);
  timer = null;
}

/** Team / assignments changed → reload team, recount, full sweep next tick. */
function reset() {
  team = null;
  pastCache = null;
  counts = new Map();
  bookmark = 0;
  skipped.clear();
  clearAccessCache();
}

// ── Admin (NHQ) ──────────────────────────────────────────────────────────
/** Change log row (same shape as repos/admin.js: changes = { field: { from, to } }). */
async function audit(by, action, changes) {
  const target = { type: 'split', id: '', name: 'Split team' };
  await col('annotation_audit').insertOne({ at: new Date(), by: { id: by.id, name: by.name }, action, target, changes });
}

/**
 * All-time captures per member, for the Split team tab. Days before today are counted once and kept
 * (they only change on team changes / moves → reset() clears); today is counted live and added on top.
 * fresh = exact full count (before removing members).
 */
let pastCache = null; // { day, value: Promise<Map> }
async function totals(fresh = false) {
  if (fresh) return countTotals();
  const today = istDay(new Date());
  if (!pastCache || pastCache.day !== today) {
    const value = countTotals({ $ne: today });
    pastCache = { day: today, value };
    value.catch(() => (pastCache = null));
  }
  const [past, now] = await Promise.all([pastCache.value, countDay(today)]);
  const out = new Map(past);
  for (const [id, n] of now) out.set(id, (out.get(id) ?? 0) + n.total);
  return out;
}
async function countTotals(day) {
  const rows = await col(SCANS)
    .aggregate([
      { $match: dashed({ assigned_to: { $exists: true }, ...(day ? { assigned_day: day } : {}) }) },
      { $group: { _id: { a: `$${dash('assigned_to')}`, e: KEY_EXPR } } },
      { $group: { _id: '$_id.a', n: { $sum: 1 } } },
    ])
    .toArray();
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

/** Team + today / total counts + users that can be added. */
export async function overview() {
  await loadTeam();
  const today = istDay(new Date());
  const [t, c, users] = await Promise.all([
    totals(),
    countDay(today),
    col('users')
      .find({ id: { $exists: true } }, { projection: { _id: 0, id: 1, name: 1, email: 1, role: 1, status: 1, split_team: 1, split_joined_at: 1 } })
      .toArray(),
  ]);
  const name = (u) => String(u.name || u.email || u.id);
  const members = users
    .filter((u) => u.split_team === true && !isSuperAdmin(roleKey(u.role)))
    .map((u) => ({
      id: String(u.id),
      name: name(u),
      email: u.email ? String(u.email) : '',
      active: u.status !== false,
      joinedAt: u.split_joined_at ? new Date(u.split_joined_at).toISOString() : null,
      today: c.get(String(u.id))?.total ?? 0,
      todaySdk: c.get(String(u.id))?.sdk ?? 0,
      total: t.get(String(u.id)) ?? 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const candidates = users
    .filter((u) => u.split_team !== true && u.status !== false && !isSuperAdmin(roleKey(u.role)))
    .map((u) => ({ id: String(u.id), name: name(u), email: u.email ? String(u.email) : '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const iso = (d) => (d ? d.toISOString() : null);
  return {
    startedAt: team.startId ? team.startId.getTimestamp().toISOString() : null,
    today,
    members,
    candidates,
    // Assigner health on the backend copy that answered this request.
    assigner: {
      server: status.server,
      bootAt: iso(status.bootAt),
      running: !!timer || !!running,
      lastRunAt: iso(status.lastRunAt),
      lastError: status.lastError ? { at: iso(status.lastError.at), message: status.lastError.message } : null,
      members: status.members,
      waiting: status.waiting,
      today: status.today.day === today ? { found: status.today.found, assigned: status.today.assigned, keptShared: status.today.keptShared } : { found: 0, assigned: 0, keptShared: 0 },
    },
  };
}

async function addMembers(ids, by) {
  if (!ids.length) return [];
  const docs = await col('users').find({ id: { $in: ids } }, { projection: { _id: 0, id: 1, role: 1, status: 1, name: 1 } }).toArray();
  if (docs.length !== ids.length) throw new HttpError(400, 'Unknown user');
  const bad = docs.find((u) => isSuperAdmin(roleKey(u.role)) || u.status === false);
  if (bad) throw new HttpError(400, `${bad.name || bad.id} can't join the split team (NHQ or inactive)`);
  await col('users').updateMany({ id: { $in: ids }, split_team: { $ne: true } }, { $set: { split_team: true, split_joined_at: new Date() } });
  await audit(by, 'split.add', { members: { from: null, to: docs.map((u) => u.name || u.id) } });
  return ids;
}

/** Set team = `ids`. Removing a member only when they hold no captures (move them first). */
export async function setTeam(ids, by) {
  const wanted = [...new Set(ids.map(String))];
  const cur = (await loadTeam()).members.map((m) => m.id);
  const add = wanted.filter((id) => !cur.includes(id));
  const remove = cur.filter((id) => !wanted.includes(id));
  if (remove.length) {
    const t = await totals(true); // must be exact before removing anyone
    const busy = remove.filter((id) => (t.get(id) ?? 0) > 0);
    if (busy.length) throw new HttpError(409, `Move their captures first: ${busy.join(', ')}`);
  }
  await addMembers(add, by);
  if (remove.length) {
    await col('users').updateMany({ id: { $in: remove } }, { $unset: { split_team: '', split_joined_at: '' } });
    await audit(by, 'split.remove', { members: { from: remove, to: null } });
  }
  reset();
  assignNow().catch(() => {});
  return overview();
}

/**
 * Balance past IST days (fromDay..toDay): per day, every active member gets the same number of SDK edited and of
 * normal captures. Nobody's captures are shared out; assigned ones move only where needed.
 * Never moved: finished work (approved / dashboard-edited) and captures of inactive members (use Move for those).
 * Day of nobody's capture = newest capture time (same day the lists show). dry = preview only.
 */
export async function divideDays({ fromDay, toDay, dry }, by) {
  const { members } = await loadTeam();
  const active = members.filter((m) => m.active).map((m) => m.id);
  if (!active.length) throw new HttpError(400, 'Add people to the team first');
  const { start } = istWindow(fromDay, fromDay);
  const { end } = istWindow(toDay, toDay);
  const projection = { env_id: 1, request_id: 1, [PD ? 'created_at' : 'started_at']: 1, timestamp: 1, ...dashed({ assigned_to: 1, assigned_day: 1, assigned_sdk: 1 }) };
  const range = { $gte: start, $lte: end };
  const [inWindow, assigned] = await Promise.all([
    col(SCANS)
      .find(
        { env_id: { $type: 'string' }, ...(PD ? { created_at: range } : { $or: [{ timestamp: range }, { started_at: range }] }) },
        { projection },
      )
      .map(flat)
      .toArray(),
    col(SCANS).find(dashed({ assigned_day: { $gte: fromDay, $lte: toDay }, assigned_to: { $exists: true } }), { projection }).map(flat).toArray(),
  ]);
  // Units: key → { doc, t, owner, day, flag }
  const units = new Map();
  for (const d of assigned) units.set(keyOf(d), { doc: d, t: timeOf(d).getTime(), owner: String(d.assigned_to), day: d.assigned_day, flag: d.assigned_sdk });
  const free = new Map();
  const taken = new Set(inWindow.filter((d) => d.assigned_to != null).map(keyOf)); // has an owner (maybe under another day)
  for (const d of inWindow) {
    const k = keyOf(d);
    if (units.has(k) || taken.has(k)) continue;
    const u = free.get(k) ?? { doc: d, t: 0, inserted: 0, owner: null };
    u.t = Math.max(u.t, timeOf(d).getTime());
    u.inserted = Math.max(u.inserted, d._id.getTimestamp().getTime());
    free.set(k, u);
  }
  // Owner may sit on a doc outside the window (retake another day).
  const keys = [...free.keys()];
  for (let i = 0; i < keys.length; i += 1000) {
    const more = await col(SCANS)
      .find({ ...byKeys(keys.slice(i, i + 1000)), ...dashed({ assigned_to: { $exists: true } }) }, { projection: { _id: 0, env_id: 1, request_id: 1 } })
      .toArray();
    for (const d of more) free.delete(keyOf(d));
  }
  for (const [k, u] of free) {
    if (Date.now() - u.inserted < WAIT_MS) continue; // just arrived → the assigner handles it
    units.set(k, { ...u, day: istDay(new Date(u.t)) });
  }

  const facts = await splitFacts([...units.keys()]);
  const byDay = new Map();
  for (const [key, u] of units) {
    u.sdk = !!facts.get(key)?.sdk;
    if (u.owner != null && !active.includes(u.owner)) continue;
    if (!byDay.has(u.day)) byDay.set(u.day, []);
    byDay.get(u.day).push({ key, sdk: u.sdk, owner: u.owner, done: !!facts.get(key)?.done, t: u.t });
  }
  const sum = new Map(active.map((id) => [id, { id, before: { sdk: 0, normal: 0 }, after: { sdk: 0, normal: 0 } }]));
  const changes = []; // [key, new owner]
  for (const [, items] of byDay) {
    const r = balanceDay(active, items);
    changes.push(...r.to);
    for (const id of active)
      for (const side of ['before', 'after'])
        for (const kind of ['sdk', 'normal']) sum.get(id)[side][kind] += r[side].get(id)[kind];
  }
  const shared = changes.filter(([k]) => units.get(k).owner == null).length;
  const summary = { captures: changes.length, shared, moved: changes.length - shared, days: byDay.size, perMember: [...sum.values()] };
  if (dry || !changes.length) return { ...summary, done: false };

  const now = new Date();
  const target = new Map(changes);
  const ops = [];
  for (const [key, u] of units) {
    const to = target.get(key);
    if (!to && u.flag === u.sdk) continue;
    ops.push({
      updateMany: {
        // Owner changed meanwhile → left alone.
        filter: { ...byKey(key, u.doc), ...dashed({ assigned_to: u.owner ?? { $exists: false } }) },
        update: { $set: dashed({ assigned_sdk: u.sdk, ...(to ? { assigned_to: to, assigned_day: u.day, assigned_at: now, assigned_by: by.id } : {}) }) },
      },
    });
  }
  for (let i = 0; i < ops.length; i += 500) await col(SCANS).bulkWrite(ops.slice(i, i + 500), { ordered: false });
  await audit(by, 'split.divide', {
    days: { from: null, to: fromDay === toDay ? fromDay : `${fromDay} – ${toDay}` },
    captures: { from: null, to: changes.length },
  });
  reset();
  return { ...summary, done: true };
}

/** Move `from`'s captures (assigned days fromDay..toDay) to `to` (joins team if needed). */
export async function move({ from, to, fromDay, toDay }, by) {
  if (from === to) throw new HttpError(400, 'Pick a different person');
  const { members } = await loadTeam();
  if (!members.some((m) => m.id === to)) await addMembers([to], by);
  const filter = dashed({ assigned_to: from, assigned_day: { $gte: fromDay, $lte: toDay } });
  const envs = [...new Set((await col(SCANS).find(filter, { projection: { _id: 0, env_id: 1, request_id: 1 } }).toArray()).map(keyOf))];
  const res = await col(SCANS).updateMany(filter, { $set: dashed({ assigned_to: to, assigned_at: new Date(), assigned_by: by.id }) });
  await audit(by, 'split.move', {
    owner: { from, to },
    days: { from: null, to: fromDay === toDay ? fromDay : `${fromDay} – ${toDay}` },
    captures: { from: null, to: envs.length },
  });
  reset();
  return { moved: envs.length, ...(await overview()) };
}

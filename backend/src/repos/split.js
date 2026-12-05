/**
 * Split team (Mongo only): NHQ picks members; NEW captures are divided equally among them, per IST day.
 *
 *   users:    split_team: true, split_joined_at: Date
 *   metadata: assigned_to (user id), assigned_day ('YYYY-MM-DD' IST of capture), assigned_at, assigned_by ('auto' | NHQ id)
 *
 * - Unit = REQUEST (request_id; old docs without one → env_id), same as list rows (2026-12-04).
 *   All docs of a request get the same owner; counts = distinct requests.
 * - "New" = request whose FIRST metadata doc was inserted after the team started
 *   (start = earliest split_joined_at). Older captures are never assigned → every member sees them.
 * - Assigner runs always (not only while browsers poll): every 30s + right before live announces.
 *   Recapture of an assigned capture → same owner. New capture → member with fewest captures that day.
 * - Writes are conditional (assigned_to missing) → never overwrites, safe with several backend copies.
 * - Members see: unassigned (old) captures of every client + captures assigned to them (repos/mongo.js scope()).
 */
import os from 'node:os';
import { ObjectId } from 'mongodb';
import { HttpError } from '../lib/httpError.js';
import { istDay, istWindow } from '../lib/istDay.js';
import { isSuperAdmin, roleKey } from '../lib/permissions.js';
import { clearAccessCache, getDb, refreshAccess } from './mongo.js';

const TICK_MS = 30_000; // same pace as live updates (live also runs it right before announcing)
const OVERLAP_MS = 120_000;
const BATCH = 5000;
// Team re-read from DB this often: other backend copies may have changed it (each copy has its own memory).
const TEAM_TTL_MS = 60_000;

const col = (n) => getDb().collection(n);

/** Unit key of a metadata doc: request_id when set, else env_id (same as list rows). */
const keyOf = (d) => (d.request_id != null && d.request_id !== '' ? String(d.request_id) : d.env_id);
/** Same key inside an aggregation. */
const KEY_EXPR = { $cond: [{ $in: [{ $ifNull: ['$request_id', ''] }, ['']] }, '$env_id', { $toString: '$request_id' }] };
/** Docs of these unit keys (request ids or, for old docs, env ids). */
const byKeys = (keys) => ({ $or: [{ request_id: { $in: keys } }, { env_id: { $in: keys }, request_id: { $in: [null, ''] } }] });
/** Docs of one unit. */
const byKey = (k, d) => (d?.request_id != null && d.request_id !== '' ? { request_id: d.request_id } : { env_id: k, request_id: { $in: [null, ''] } });

let team = null; // { members: [{ id, active, joinedAt }], startId: ObjectId | null }
let counts = new Map(); // day → Map<userId, captures>
let bookmark = 0; // newest insert time handled (ms)
let timer = null;
let running = null; // in-flight assign() promise (serialised)
const skipped = new Set(); // env ids of OLD captures seen with new docs (recaptures) → not assigned
let failures = 0;
// Last assigner run on THIS backend copy (shown in the Split team tab).
const status = { server: os.hostname(), bootAt: new Date(), lastRunAt: null, lastError: null, members: 0, found: 0, assigned: 0, keptShared: 0, today: { found: 0, assigned: 0, keptShared: 0 } };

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

/** Requests per member for one IST day. */
async function countDay(day) {
  const rows = await col('metadata')
    .aggregate([
      { $match: { assigned_day: day, assigned_to: { $exists: true } } },
      { $group: { _id: { a: '$assigned_to', e: KEY_EXPR } } },
      { $group: { _id: '$_id.a', n: { $sum: 1 } } },
    ])
    .toArray();
  return new Map(rows.map((r) => [String(r._id), r.n]));
}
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

async function pick(day, members) {
  const c = await dayCounts(day);
  let best = null;
  for (const m of members) if (!best || (c.get(m.id) ?? 0) < (c.get(best.id) ?? 0)) best = m;
  return best;
}

/** One pass: unassigned docs inserted since `fromMs` (or since team start). Returns envs assigned. */
async function assignPass(fromMs) {
  const { members, startId } = await getTeam();
  const active = members.filter((m) => m.active);
  if (!startId || !active.length) return 0;
  const from = fromMs ? ObjectId.createFromTime(Math.floor(fromMs / 1000)) : startId;
  const lower = from.getTimestamp() > startId.getTimestamp() ? from : startId;
  const docs = await col('metadata')
    .find(
      { _id: { $gte: lower }, assigned_to: { $exists: false }, env_id: { $type: 'string' } },
      { projection: { env_id: 1, request_id: 1, started_at: 1, timestamp: 1 } },
    )
    .sort({ _id: 1 })
    .limit(BATCH)
    .toArray();
  for (const d of docs) bookmark = Math.max(bookmark, d._id.getTimestamp().getTime());
  // First doc per request (insert order) → capture time / day.
  const envs = new Map(); // unit key → first doc
  for (const d of docs) {
    const k = keyOf(d);
    if (!skipped.has(k) && !envs.has(k)) envs.set(k, d);
  }
  if (!envs.size) return 0;
  status.found += envs.size;
  const ids = [...envs.keys()];
  const [owned, old] = await Promise.all([
    col('metadata')
      .find({ ...byKeys(ids), assigned_to: { $exists: true } }, { projection: { _id: 0, env_id: 1, request_id: 1, assigned_to: 1, assigned_day: 1 } })
      .toArray(),
    col('metadata').find({ ...byKeys(ids), _id: { $lt: startId } }, { projection: { _id: 0, env_id: 1, request_id: 1 } }).toArray(),
  ]);
  const ownerOf = new Map(owned.map((o) => [keyOf(o), o]));
  const oldSet = new Set(old.map(keyOf));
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
    if (prev) {
      to = String(prev.assigned_to); // retake → same owner
      day = prev.assigned_day ?? istDay(timeOf(d));
    } else {
      day = istDay(timeOf(d));
      to = (await pick(day, active))?.id;
      fresh = true;
    }
    if (!to) continue;
    const res = await col('metadata').updateMany(
      { ...byKey(env, d), assigned_to: { $exists: false } },
      { $set: { assigned_to: to, assigned_day: day, assigned_at: now, assigned_by: 'auto' } },
    );
    if (fresh && res.modifiedCount) {
      const c = await dayCounts(day);
      c.set(to, (c.get(to) ?? 0) + 1);
    }
    n += 1;
  }
  status.assigned += n;
  if (skipped.size > 50_000) skipped.clear();
  if (n) refreshAccess(); // only new owners added → light refresh, not a full re-read
  return n;
}

/** Assign everything pending now (serialised). Live poller awaits this before announcing. */
export function assignNow() {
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
  try {
    await col('metadata').createIndex({ assigned_to: 1 });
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
  for (const [id, n] of now) out.set(id, (out.get(id) ?? 0) + n);
  return out;
}
async function countTotals(day) {
  const rows = await col('metadata')
    .aggregate([
      { $match: { assigned_to: { $exists: true }, ...(day ? { assigned_day: day } : {}) } },
      { $group: { _id: { a: '$assigned_to', e: KEY_EXPR } } },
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
      today: c.get(String(u.id)) ?? 0,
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
 * Divide captures of past IST days (fromDay..toDay) that nobody owns yet, equally per day among active members.
 * dry = preview only. Capture day = newest capture time of the capture (same day the lists show).
 * Already-assigned captures are untouched and count towards the per-day balance.
 */
export async function divideDays({ fromDay, toDay, dry }, by) {
  const { members } = await loadTeam();
  const active = members.filter((m) => m.active);
  if (!active.length) throw new HttpError(400, 'Add people to the team first');
  const { start } = istWindow(fromDay, fromDay);
  const { end } = istWindow(toDay, toDay);
  const docs = await col('metadata')
    .find(
      { env_id: { $type: 'string' }, $or: [{ timestamp: { $gte: start, $lte: end } }, { started_at: { $gte: start, $lte: end } }] },
      { projection: { env_id: 1, request_id: 1, started_at: 1, timestamp: 1, assigned_to: 1 } },
    )
    .toArray();
  // request → newest capture time; skip requests that already have an owner.
  const owned = new Set(docs.filter((d) => d.assigned_to != null).map(keyOf));
  const latest = new Map();
  const docOf = new Map(); // key → a doc (for its request_id)
  for (const d of docs) {
    const k = keyOf(d);
    if (owned.has(k)) continue;
    const t = timeOf(d);
    if (!latest.has(k) || t > latest.get(k)) latest.set(k, t);
    docOf.set(k, d);
  }
  if (latest.size) {
    // Owner may sit on a doc outside the window (retake another day).
    const keys = [...latest.keys()];
    for (let i = 0; i < keys.length; i += 1000) {
      const more = await col('metadata')
        .find({ ...byKeys(keys.slice(i, i + 1000)), assigned_to: { $exists: true } }, { projection: { _id: 0, env_id: 1, request_id: 1 } })
        .toArray();
      for (const d of more) latest.delete(keyOf(d));
    }
  }
  const byDay = new Map();
  for (const [env, t] of [...latest].sort((a, b) => a[1] - b[1])) {
    const day = istDay(t);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(env);
  }
  // Plan per day: each capture → member with fewest that day (existing counts included).
  const plan = new Map(); // userId → envs
  const perMember = new Map();
  for (const [day, envs] of byDay) {
    const c = new Map(await countDay(day));
    for (const env of envs) {
      let best = null;
      for (const m of active) if (!best || (c.get(m.id) ?? 0) < (c.get(best.id) ?? 0)) best = m;
      c.set(best.id, (c.get(best.id) ?? 0) + 1);
      if (!plan.has(day)) plan.set(day, []);
      plan.get(day).push([env, best.id]);
      perMember.set(best.id, (perMember.get(best.id) ?? 0) + 1);
    }
  }
  const summary = {
    captures: latest.size,
    days: [...byDay].map(([day, envs]) => ({ day, captures: envs.length })),
    perMember: active.map((m) => ({ id: m.id, captures: perMember.get(m.id) ?? 0 })),
  };
  if (dry || !latest.size) return { ...summary, done: false };
  const now = new Date();
  const ops = [];
  for (const [day, list] of plan)
    for (const [env, to] of list)
      ops.push({
        updateMany: {
          filter: { ...byKey(env, docOf.get(env)), assigned_to: { $exists: false } },
          update: { $set: { assigned_to: to, assigned_day: day, assigned_at: now, assigned_by: by.id } },
        },
      });
  for (let i = 0; i < ops.length; i += 500) await col('metadata').bulkWrite(ops.slice(i, i + 500), { ordered: false });
  await audit(by, 'split.divide', {
    days: { from: null, to: fromDay === toDay ? fromDay : `${fromDay} – ${toDay}` },
    captures: { from: null, to: latest.size },
  });
  reset();
  return { ...summary, done: true };
}

/** Move `from`'s captures (assigned days fromDay..toDay) to `to` (joins team if needed). */
export async function move({ from, to, fromDay, toDay }, by) {
  if (from === to) throw new HttpError(400, 'Pick a different person');
  const { members } = await loadTeam();
  if (!members.some((m) => m.id === to)) await addMembers([to], by);
  const filter = { assigned_to: from, assigned_day: { $gte: fromDay, $lte: toDay } };
  const envs = [...new Set((await col('metadata').find(filter, { projection: { _id: 0, env_id: 1, request_id: 1 } }).toArray()).map(keyOf))];
  const res = await col('metadata').updateMany(filter, { $set: { assigned_to: to, assigned_at: new Date(), assigned_by: by.id } });
  await audit(by, 'split.move', {
    owner: { from, to },
    days: { from: null, to: fromDay === toDay ? fromDay : `${fromDay} – ${toDay}` },
    captures: { from: null, to: envs.length },
  });
  reset();
  return { moved: envs.length, ...(await overview()) };
}

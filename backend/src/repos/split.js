/**
 * Split team (Mongo only): NHQ picks members; NEW captures are divided equally among them, per IST day.
 * SDK edited and normal captures are two piles, each divided equally (2026-12-19).
 *
 *   users:    split_team: true, split_joined_at: Date
 *   session_results (row docs only, never retakes):
 *             assigned_to (user id), assigned_day ('YYYY-MM-DD' IST of capture), assigned_at, assigned_by ('auto' | NHQ id),
 *             assigned_sdk (true = counted as SDK edited; missing = assigned before 2026-12-19)
 *
 * - Unit = list row (lib/rowKey.js) = one doc. Retakes show on their row → same owner by themselves.
 * - "New" = inserted after the team started (start = earliest split_joined_at). Older captures are never assigned
 *   by themselves → every member sees them, unless NHQ balances those days (divideDays).
 * - Owners used to live in `metadata` → copied over once (copyOwners), before the first assigning.
 * - Assigner runs always (not only while browsers poll): every 30s + right before live announces.
 *   New capture → waits 2 min (SDK edits land in 30–60s; hidden from
 *   members meanwhile, see rowsMatch in mongo.js) → member with fewest of its kind (SDK edited / normal) that day.
 * - SDK edit later than that → catchLateEdits(): swapped with a normal capture if the piles got uneven.
 *   Finished work (approved / dashboard-edited) never moves.
 * - Writes are conditional (assigned_to missing) → never overwrites, safe with several backend copies.
 * - Members see: unassigned (old) captures of every client + captures assigned to them (repos/mongo.js scope()).
 */
import os from 'node:os';
import { ObjectId } from 'mongodb';
import { HttpError } from '../lib/httpError.js';
import { istDay, istWindow } from '../lib/istDay.js';
import { ROWS_ONLY, toIds } from '../lib/rowKey.js';
import { balanceDay } from '../lib/splitBalance.js';
import { isSuperAdmin, roleKey } from '../lib/permissions.js';
import { ROW_KEY_FIELDS, clearAccessCache, getDb, refreshAccess, rowKeysOf, splitFacts } from './mongo.js';

const TICK_MS = 30_000; // same pace as live updates (live also runs it right before announcing)
const OVERLAP_MS = 120_000;
const WAIT_MS = 120_000; // new capture waits this long for its SDK edit
const LATE_MS = 24 * 60 * 60_000; // SDK edits on captures older than this: not looked at any more
const BATCH = 5000;
// Team re-read from DB this often: other backend copies may have changed it (each copy has its own memory).
const TEAM_TTL_MS = 60_000;

const col = (n) => getDb().collection(n);

const OWNED = { ...ROWS_ONLY, assigned_to: { $exists: true } };

let team = null; // { members: [{ id, active, joinedAt }], startId: ObjectId | null }
let counts = new Map(); // day → Map<userId, { sdk, normal, total }>
let bookmark = 0; // newest insert time handled (ms)
let timer = null;
let running = null; // in-flight assign() promise (serialised)
const lateSeen = new Map(); // scan id → edited_values already looked at (catchLateEdits)
let failures = 0;
// Last assigner run on THIS backend copy (shown in the Split team tab).
const status = { server: os.hostname(), bootAt: new Date(), lastRunAt: null, lastError: null, members: 0, found: 0, assigned: 0, waiting: 0, today: { found: 0, assigned: 0 } };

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

/** Captures per member for one IST day → { sdk, normal, total }. */
async function countDay(day) {
  const rows = await col('session_results')
    .aggregate([
      { $match: { ...OWNED, assigned_day: day } },
      { $group: { _id: '$assigned_to', n: { $sum: 1 }, sdk: { $sum: { $cond: [{ $eq: ['$assigned_sdk', true] }, 1, 0] } } } },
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
  const date = d.created_at ? new Date(d.created_at) : null;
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

/** One pass: unassigned docs inserted since `fromMs` (or since team start). Returns how many got an owner. */
async function assignPass(fromMs) {
  const { members, startId } = await getTeam();
  const active = members.filter((m) => m.active);
  if (!startId || !active.length) return 0;
  const from = fromMs ? ObjectId.createFromTime(Math.floor(fromMs / 1000)) : startId;
  const lower = from.getTimestamp() > startId.getTimestamp() ? from : startId;
  const docs = await col('session_results')
    .find({ ...ROWS_ONLY, _id: { $gte: lower }, assigned_to: { $exists: false } }, { projection: { created_at: 1 } })
    .sort({ _id: 1 })
    .limit(BATCH)
    .toArray();
  status.waiting = 0;
  const ready = [];
  let firstWaiting = Infinity;
  for (const d of docs) {
    const at = d._id.getTimestamp().getTime();
    bookmark = Math.max(bookmark, at);
    // Just arrived → wait for a possible SDK edit; next ticks must still see it.
    if (Date.now() - at < WAIT_MS) {
      firstWaiting = Math.min(firstWaiting, at);
      status.waiting += 1;
    } else ready.push(d);
  }
  bookmark = Math.min(bookmark, firstWaiting);
  if (!ready.length) return 0;
  status.found += ready.length;
  const facts = await splitFacts(ready.map((d) => String(d._id)));
  const now = new Date();
  let n = 0;
  for (const d of ready) {
    const day = istDay(timeOf(d));
    const sdk = !!facts.get(String(d._id))?.sdk;
    const kind = sdk ? 'sdk' : 'normal';
    const to = (await pick(day, active, kind)).id;
    const res = await col('session_results').updateOne(
      { _id: d._id, assigned_to: { $exists: false } },
      { $set: { assigned_to: to, assigned_day: day, assigned_at: now, assigned_by: 'auto', assigned_sdk: sdk } },
    );
    if (!res.modifiedCount) continue; // another backend copy was faster
    const c = await dayCounts(day);
    const cur = c.get(to) ?? NONE;
    c.set(to, { ...cur, [kind]: cur[kind] + 1, total: cur.total + 1 });
    n += 1;
  }
  status.assigned += n;
  if (n) refreshAccess();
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
      { projection: { ...ROW_KEY_FIELDS, edited_values: 1 } },
    )
    .toArray();
  const fresh = edits
    .map((e) => ({ ...e, text: JSON.stringify(e.edited_values) }))
    .filter((e) => lateSeen.get(String(e._id)) !== e.text);
  if (!fresh.length) return;
  const rowOf = await rowKeysOf(fresh); // edit may sit on a retake → its row
  const owned = new Map();
  const keys = [...new Set([...rowOf.values()].filter(Boolean))];
  for (let i = 0; i < keys.length; i += 1000) {
    const docs = await col('session_results')
      .find({ ...OWNED, _id: { $in: toIds(keys.slice(i, i + 1000)) } }, { projection: { assigned_to: 1, assigned_day: 1, assigned_sdk: 1 } })
      .toArray();
    for (const d of docs) owned.set(String(d._id), d); // no owner yet → the assigner counts it right itself
  }
  const todo = [...owned].filter(([, d]) => d.assigned_sdk !== true).map(([k]) => k);
  const facts = await splitFacts(todo);
  let moved = false;
  for (const k of todo) {
    const f = facts.get(k);
    if (!f?.sdk) continue;
    const d = owned.get(k);
    // Conditional on the old mark → with several backend copies only one does the swap.
    const res = await col('session_results').updateOne(
      { _id: d._id, assigned_to: d.assigned_to, assigned_sdk: d.assigned_sdk === false ? false : { $exists: false } },
      { $set: { assigned_sdk: true } },
    );
    if (!res.modifiedCount) continue;
    counts.delete(d.assigned_day);
    if (d.assigned_sdk === false && !f.done && (await swapLate(d, active))) moved = true;
  }
  for (const e of fresh) if (owned.has(rowOf.get(String(e._id)))) lateSeen.set(String(e._id), e.text);
  if (lateSeen.size > 50_000) lateSeen.clear();
  if (moved) clearAccessCache(); // owners changed → full re-read
}

async function swapLate(d, active) {
  const from = String(d.assigned_to);
  const day = d.assigned_day;
  const c = await countDay(day);
  const to = active.filter((m) => m.id !== from).sort((a, b) => (c.get(a.id) ?? NONE).sdk - (c.get(b.id) ?? NONE).sdk)[0]?.id;
  if (!to || (c.get(from) ?? NONE).sdk - (c.get(to) ?? NONE).sdk < 2) return false;
  // Newest untouched normal capture of the other person goes back (least likely being worked on).
  const theirs = await col('session_results')
    .find({ ...OWNED, assigned_day: day, assigned_to: to, assigned_sdk: false }, { projection: { _id: 1 } })
    .sort({ _id: -1 })
    .limit(50)
    .toArray();
  const facts = await splitFacts(theirs.map((x) => String(x._id)));
  const back = theirs.find((x) => {
    const f = facts.get(String(x._id));
    return f && !f.done && !f.sdk;
  });
  if (!back && active.some((m) => m.id === from)) return false; // nothing to give back → later captures even it out
  const set = (owner) => ({ $set: { assigned_to: owner, assigned_at: new Date(), assigned_by: 'auto' } });
  const res = await col('session_results').updateOne({ _id: d._id, assigned_to: from }, set(to));
  if (res.modifiedCount && back) await col('session_results').updateOne({ _id: back._id, assigned_to: to }, set(from));
  counts.delete(day);
  return res.modifiedCount > 0;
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
          clearAccessCache();
        }
        counts = new Map(); // other copies may have assigned too
      }
      status.lastRunAt = new Date();
      // Running totals for today's IST day (shown in the Split team tab).
      const day = istDay(new Date());
      if (status.today.day !== day) status.today = { day, found: 0, assigned: 0 };
      const before = { found: status.found, assigned: status.assigned };
      try {
        return await runPasses();
      } finally {
        status.today.found += status.found - before.found;
        status.today.assigned += status.assigned - before.assigned;
      }
    } finally {
      running = null;
    }
  })();
  return running;
}

/**
 * Once per database: owners saved on `metadata` (before 2026-12-30) → the rows in session_results, so nobody loses
 * their captures. Only fills rows without an owner. Nothing is assigned before this finished (marker doc saved).
 */
let ownersCopied = false;
async function copyOwners() {
  if (ownersCopied) return;
  const mark = { _id: 'owners_from_metadata' };
  if (!(await col('dashboard_setup').findOne(mark))) {
    const cursor = col('session_results').aggregate(
      [
        { $match: { ...ROWS_ONLY, assigned_to: { $exists: false }, metadata_id: { $type: 'objectId' } } },
        { $project: { metadata_id: 1 } },
        {
          $lookup: { from: 'metadata', localField: 'metadata_id', foreignField: '_id', as: 'm' },
        },
        { $project: { m: { $arrayElemAt: ['$m', 0] } } },
        { $match: { 'm.assigned_to': { $exists: true } } },
        { $project: Object.fromEntries(OWNER_FIELDS.map((k) => [`m.${k}`, 1])) },
      ],
      { allowDiskUse: true },
    );
    let ops = [];
    let n = 0;
    const flush = async () => {
      if (ops.length) n += (await col('session_results').bulkWrite(ops, { ordered: false })).modifiedCount;
      ops = [];
    };
    for await (const d of cursor) {
      ops.push({ updateOne: { filter: { _id: d._id, assigned_to: { $exists: false } }, update: { $set: d.m } } });
      if (ops.length >= 1000) await flush();
    }
    await flush();
    await col('dashboard_setup').updateOne(mark, { $set: { at: new Date(), copied: n } }, { upsert: true });
    console.log(`[split] owners copied to session_results: ${n}`);
    counts = new Map();
    pastCache = null;
    clearAccessCache();
  }
  ownersCopied = true;
}
const OWNER_FIELDS = ['assigned_to', 'assigned_day', 'assigned_at', 'assigned_by', 'assigned_sdk'];

async function runPasses() {
  await copyOwners();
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

/** Boot: start the always-on assigner (indexes: repos/mongo.js). */
export async function startAssigner() {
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
  const rows = await col('session_results')
    .aggregate([
      { $match: { ...OWNED, ...(day ? { assigned_day: day } : {}) } },
      { $group: { _id: '$assigned_to', n: { $sum: 1 } } },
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
      today: status.today.day === today ? { found: status.today.found, assigned: status.today.assigned } : { found: 0, assigned: 0 },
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
  await copyOwners();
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
  await copyOwners();
  const { members } = await loadTeam();
  const active = members.filter((m) => m.active).map((m) => m.id);
  if (!active.length) throw new HttpError(400, 'Add people to the team first');
  const { start } = istWindow(fromDay, fromDay);
  const { end } = istWindow(toDay, toDay);
  const projection = { created_at: 1, assigned_to: 1, assigned_day: 1, assigned_sdk: 1 };
  const [inWindow, assigned] = await Promise.all([
    col('session_results')
      .find({ ...ROWS_ONLY, created_at: { $gte: start, $lte: end }, assigned_to: null }, { projection })
      .toArray(),
    col('session_results').find({ ...OWNED, assigned_day: { $gte: fromDay, $lte: toDay } }, { projection }).toArray(),
  ]);
  // Units: row id → { doc, t, owner, day, flag }
  const units = new Map();
  for (const d of assigned) units.set(String(d._id), { doc: d, t: timeOf(d).getTime(), owner: String(d.assigned_to), day: d.assigned_day, flag: d.assigned_sdk });
  for (const d of inWindow) {
    if (Date.now() - d._id.getTimestamp().getTime() < WAIT_MS) continue; // just arrived → the assigner handles it
    units.set(String(d._id), { doc: d, t: timeOf(d).getTime(), owner: null, day: istDay(timeOf(d)) });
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
      updateOne: {
        // Owner changed meanwhile → left alone.
        filter: { _id: u.doc._id, assigned_to: u.owner },
        update: { $set: { assigned_sdk: u.sdk, ...(to ? { assigned_to: to, assigned_day: u.day, assigned_at: now, assigned_by: by.id } : {}) } },
      },
    });
  }
  for (let i = 0; i < ops.length; i += 500) await col('session_results').bulkWrite(ops.slice(i, i + 500), { ordered: false });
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
  await copyOwners();
  const { members } = await loadTeam();
  if (!members.some((m) => m.id === to)) await addMembers([to], by);
  const filter = { ...ROWS_ONLY, assigned_to: from, assigned_day: { $gte: fromDay, $lte: toDay } };
  const res = await col('session_results').updateMany(filter, { $set: { assigned_to: to, assigned_at: new Date(), assigned_by: by.id } });
  await audit(by, 'split.move', {
    owner: { from, to },
    days: { from: null, to: fromDay === toDay ? fromDay : `${fromDay} – ${toDay}` },
    captures: { from: null, to: res.modifiedCount },
  });
  reset();
  return { moved: res.modifiedCount, ...(await overview()) };
}

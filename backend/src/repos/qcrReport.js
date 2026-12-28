import { ObjectId } from 'mongodb';
import { istWindow } from '../lib/istDay.js';
import { qcrAppRow } from './mongo.js';

/**
 * Azorte store report (routes/qcrReport.js): the qcr-app rows for many stores, read in small pieces
 * so a big range never sits in memory at once.
 *   summary  — one pass over the range with a cursor, counts per store only.
 *   products — one store, one page (newest first), with an `after` cursor "<created_at ISO>_<_id>".
 * Same rows and counting rule as qcr-app: recaptures left out, capture count = qty (0 → 1) over rows with an EAN.
 */
const COLLECTION = 'session_results';
const PROJECTION = { store_id: 1, ean: 1, predicted: 1, edited_values: 1, dashboard_edited_values: 1, created_at: 1, user_id: 1 };

function rangeFilter(from, to) {
  const { start, end } = istWindow(from, to);
  return { created_at: { $gte: start, $lte: end }, is_recapture: { $ne: true } };
}

const captureOf = (row) => (row.ean ? Math.max(row.qty, 1) : 0);

export async function qcrReportSummary(database, { storeIds, from, to }) {
  const byStore = new Map(storeIds.map((id) => [id, { storeId: id, total: 0, captureCount: 0, expired: 0, nearExpiry: 0 }]));
  const cursor = database
    .collection(COLLECTION)
    .find({ store_id: { $in: storeIds.map((id) => new ObjectId(id)) }, ...rangeFilter(from, to) }, { projection: PROJECTION });
  for await (const doc of cursor) {
    const s = byStore.get(String(doc.store_id));
    if (!s) continue;
    const row = qcrAppRow(doc);
    s.total += 1;
    s.captureCount += captureOf(row);
    if (row.status === 'expired') s.expired += 1;
    else if (row.status === 'near_expiry') s.nearExpiry += 1;
  }
  return { stores: [...byStore.values()] };
}

/** "<ISO>_<24-hex>" → { at: Date, id: ObjectId } (the route has already checked the shape). */
function parseAfter(after) {
  const cut = after.lastIndexOf('_');
  return { at: new Date(after.slice(0, cut)), id: new ObjectId(after.slice(cut + 1)) };
}

export async function qcrReportProducts(database, { storeId, from, to, after, limit }) {
  const filter = { store_id: new ObjectId(storeId), ...rangeFilter(from, to) };
  if (after) {
    const { at, id } = parseAfter(after);
    filter.$or = [{ created_at: { $lt: at } }, { created_at: at, _id: { $lt: id } }];
  }
  const docs = await database
    .collection(COLLECTION)
    .find(filter, { projection: PROJECTION })
    .sort({ created_at: -1, _id: -1 })
    .limit(limit)
    .toArray();
  const last = docs[docs.length - 1];
  const next = docs.length === limit && last ? `${last.created_at.toISOString()}_${last._id}` : null;
  return { items: docs.map(qcrAppRow), next };
}

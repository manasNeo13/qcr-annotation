import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { istWindow } from '../src/lib/istDay.js';
import { qcrReportProducts, qcrReportSummary } from '../src/repos/qcrReport.js';
import { checkReportStores, productsBodySchema, summaryBodySchema } from '../src/routes/qcrReport.js';

const A = '695f552d8735812e5781695c';
const B = '695f552d8735812e5781695d';

/** Fake Db: records find() calls; find() returns a cursor that sorts/limits nothing but serves `docs`. */
function fakeDb(docs) {
  const calls = [];
  const db = {
    calls,
    collection(name) {
      assert.equal(name, 'session_results');
      return {
        find(filter, opts) {
          const call = { filter, opts };
          calls.push(call);
          const cursor = {
            sort(s) { call.sort = s; return cursor; },
            limit(n) { call.limit = n; return cursor; },
            toArray: async () => docs,
            async *[Symbol.asyncIterator]() { yield* docs; },
          };
          return cursor;
        },
      };
    },
  };
  return db;
}

const doc = (store, qty, extra = {}) => ({
  _id: new ObjectId(),
  store_id: new ObjectId(store),
  ean: '8901725015886',
  predicted: { qty, ...extra },
  created_at: new Date('2026-12-01T06:00:00Z'),
});

test('summary: filter is store ids + IST range + no recaptures, no user', async () => {
  const db = fakeDb([]);
  await qcrReportSummary(db, { storeIds: [A, B], from: '2026-12-01', to: '2026-12-02' });
  const { filter } = db.calls[0];
  assert.deepEqual(filter.store_id.$in.map(String), [A, B]);
  const w = istWindow('2026-12-01', '2026-12-02');
  assert.equal(filter.created_at.$gte.getTime(), w.start.getTime());
  assert.equal(filter.created_at.$lte.getTime(), w.end.getTime());
  assert.deepEqual(filter.is_recapture, { $ne: true });
  assert.equal(filter.user_id, undefined);
});

test('summary: counts per store, a store with no captures is kept at zero', async () => {
  const db = fakeDb([doc(A, '0'), doc(A, '3', { exp: '01-01-2020' })]);
  const out = await qcrReportSummary(db, { storeIds: [A, B], from: '2026-12-01', to: '2026-12-01' });
  assert.deepEqual(out.stores, [
    { storeId: A, total: 2, captureCount: 4, expired: 1, nearExpiry: 0 },
    { storeId: B, total: 0, captureCount: 0, expired: 0, nearExpiry: 0 },
  ]);
});

test('products: one store, newest first, cursor adds the older-than condition', async () => {
  const db = fakeDb([]);
  const t = '2026-12-01T06:00:00.000Z';
  const id = '6b2501b1b362873e6504eb68';
  await qcrReportProducts(db, { storeId: A, from: '2026-12-01', to: '2026-12-01', after: `${t}_${id}`, limit: 2 });
  const call = db.calls[0];
  assert.equal(String(call.filter.store_id), A);
  assert.deepEqual(call.sort, { created_at: -1, _id: -1 });
  assert.equal(call.limit, 2);
  const [older, sameTime] = call.filter.$or;
  assert.equal(older.created_at.$lt.toISOString(), t);
  assert.equal(sameTime.created_at.toISOString(), t);
  assert.equal(String(sameTime._id.$lt), id);
});

test('products: next is set on a full page and null on a short one', async () => {
  const two = [doc(A, '1'), doc(A, '2')];
  const full = await qcrReportProducts(fakeDb(two), { storeId: A, from: '2026-12-01', to: '2026-12-01', limit: 2 });
  assert.equal(full.items.length, 2);
  assert.equal(full.next, `${two[1].created_at.toISOString()}_${two[1]._id}`);
  const short = await qcrReportProducts(fakeDb(two.slice(0, 1)), { storeId: A, from: '2026-12-01', to: '2026-12-01', limit: 2 });
  assert.equal(short.next, null);
});

test('checkReportStores: NHQ any store; others only the stores their report token lists', () => {
  const nhq = { category: 'NHQ', reportStores: null };
  assert.doesNotThrow(() => checkReportStores(nhq, [A, B]));
  assert.doesNotThrow(() => checkReportStores({ category: 'super_admin' }, [A]));
  const manager = { category: 'store_manager', reportStores: [A] };
  assert.doesNotThrow(() => checkReportStores(manager, [A]));
  assert.throws(() => checkReportStores(manager, [A, B]), (e) => e.status === 403 && e.message === 'Not allowed for this user: ' + B);
  // an ordinary app token has no store list: no report data
  assert.throws(() => checkReportStores({ category: 'store_manager', reportStores: null }, [A]), (e) => e.status === 403 && e.message === 'This token cannot read the store report');
});

test('bodies: 51 store ids refused, reversed dates swapped, 31 days refused, bad cursor refused', () => {
  const ids = Array.from({ length: 51 }, () => String(new ObjectId()));
  assert.equal(summaryBodySchema.safeParse({ storeIds: ids, from: '2026-12-01' }).success, false);
  const swapped = summaryBodySchema.parse({ storeIds: [A], from: '2026-12-10', to: '2026-12-01' });
  assert.equal(swapped.from, '2026-12-01');
  assert.equal(swapped.to, '2026-12-10');
  assert.equal(summaryBodySchema.safeParse({ storeIds: [A], from: '2026-12-01', to: '2027-01-01' }).success, false);
  assert.equal(productsBodySchema.safeParse({ storeId: A, from: '2026-12-01', after: 'nope' }).success, false);
  assert.equal(productsBodySchema.parse({ storeId: A, from: '2026-12-01' }).limit, 5000);
  assert.equal(productsBodySchema.safeParse({ storeId: A, from: '2026-12-01', limit: 5001 }).success, false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qcrAppRow } from '../src/repos/mongo.js';

test('impossible captured dates become null instead of crashing', () => {
  const row = qcrAppRow({ _id: 'a', predicted: { mfd: '05-13-2026', exp: '00-00-0000' } });
  assert.equal(row.mfgDate, null);
  assert.equal(row.expiryDate, null);
  assert.equal(row.status, 'ok');
});

test('valid captured dates parse to YYYY-MM-DD', () => {
  const row = qcrAppRow({ _id: 'a', predicted: { exp: '31-12-2027' } });
  assert.equal(row.expiryDate, '2027-12-31');
});

test('dashboard edit wins over the captured value', () => {
  const row = qcrAppRow({ _id: 'a', predicted: { mrp: '100' }, dashboard_edited_values: { mrp: '120' } });
  assert.equal(row.mrp, 120);
});

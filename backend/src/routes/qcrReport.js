import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../lib/httpError.js';
import { parse } from '../lib/validation.js';
import { requireAppToken } from '../middleware/appAuth.js';
import { repo } from '../repos/index.js';

/**
 * Azorte store report data, called by the trends backend (it adds store names and builds JSON / Excel).
 *   POST /api/qcr-report/summary  { storeIds (1–50), from, to? }
 *     → { from, to, stores: [{ storeId, total, captureCount, expired, nearExpiry }] }
 *   POST /api/qcr-report/products { storeId, from, to?, after?, limit? (1–5000, default 5000) }
 *     → { from, to, items: [qcr-app rows], next }  (next = cursor for the following page, null at the end)
 * Auth: a trends token (same secret as /api/qcr-app). NHQ / super_admin may read any store. Anyone else
 * needs the report token trends signs for them, whose `report_stores` lists the Azorte stores in their
 * user config; only those stores are served. An ordinary app token (no list) is refused.
 * Days are IST, at most 31 days; reversed dates are swapped.
 */
const router = Router();

const NHQ_CATEGORIES = new Set(['nhq', 'super_admin']);
/** Throws 403 unless the token's user may read every store in `storeIds`. */
export function checkReportStores(appUser, storeIds) {
  if (NHQ_CATEGORIES.has(String(appUser?.category || '').toLowerCase())) return;
  if (!Array.isArray(appUser?.reportStores)) throw new HttpError(403, 'This token cannot read the store report');
  const allowed = new Set(appUser.reportStores.map((s) => s.toLowerCase()));
  const denied = storeIds.filter((s) => !allowed.has(String(s).toLowerCase()));
  if (denied.length) throw new HttpError(403, `Not allowed for this user: ${denied.join(', ')}`);
}

router.use(requireAppToken);
router.use((_req, _res, next) => next(repo.qcrReport ? undefined : new HttpError(501, 'QCR report needs the Mongo data source')));

const objectId = (label) => z.string().trim().regex(/^[a-f0-9]{24}$/i, `${label} must be a 24-character id`);
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, 'Invalid date');
const MAX_RANGE_DAYS = 31;

/** Adds the from / to rules (to defaults to from, reversed dates swapped, < 31 days) to a body schema. */
const withRange = (shape) =>
  z
    .object({ ...shape, from: day, to: day.optional() })
    .transform((v) => {
      const to = v.to ?? v.from;
      return v.from <= to ? { ...v, to } : { ...v, from: to, to: v.from };
    })
    .refine((v) => (Date.parse(v.to) - Date.parse(v.from)) / 86_400_000 < MAX_RANGE_DAYS, {
      path: ['to'],
      message: `At most ${MAX_RANGE_DAYS} days`,
    });

export const summaryBodySchema = withRange({
  storeIds: z.array(objectId('storeId')).min(1, 'storeIds is required').max(50, 'At most 50 stores per call'),
});
export const productsBodySchema = withRange({
  storeId: objectId('storeId'),
  after: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z_[a-f0-9]{24}$/i, 'after must be the next value from the last page')
    .optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(5000),
});

router.post('/summary', async (req, res) => {
  const body = parse(summaryBodySchema, req.body ?? {});
  checkReportStores(req.appUser, body.storeIds);
  const { stores } = await repo.qcrReport.summary(body);
  res.json({ from: body.from, to: body.to, stores });
});

router.post('/products', async (req, res) => {
  const body = parse(productsBodySchema, req.body ?? {});
  checkReportStores(req.appUser, [body.storeId]);
  const { items, next } = await repo.qcrReport.products(body);
  res.json({ from: body.from, to: body.to, items, next });
});

export default router;

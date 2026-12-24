import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../lib/httpError.js';
import { parse } from '../lib/validation.js';
import { requireAppToken } from '../middleware/appAuth.js';
import { repo } from '../repos/index.js';

/**
 * Product data for the neo_QA app (login + token renewal stay in that app's backend). Data only, no images.
 *   GET /api/qcr-app/products ?storeId&from&to&page&pageSize
 *     → { items: [{ id, ean, mrp, price, batch, mfgDate, expiryDate, qty, status, capturedAt, userId }],
 *         total, page, pageSize, captureCount }
 *   GET /api/qcr-app/count    ?storeId&from&to → { captureCount, total }
 * Auth: Bearer <neo_QA access token> (see middleware/appAuth.js). The user is taken FROM the token, not the
 * query, so a user only ever reads their own captures. storeId = that app's store _id (trusted from the app;
 * this DB has no user_config to check it against). Days are IST; to defaults to from.
 * captureCount = sum of qty over rows with an EAN (qty 0 counts as 1). No tester count / SOH.
 */
const router = Router();

router.use(requireAppToken);
router.use((_req, _res, next) => next(repo.qcrApp ? undefined : new HttpError(501, 'QCR app data needs the Mongo data source')));

const objectId = (label) => z.string().trim().regex(/^[a-f0-9]{24}$/i, `${label} must be a 24-character id`);
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const day = z
  .string()
  .regex(ISO, 'Use YYYY-MM-DD')
  .refine((v) => new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, 'Invalid date');

const MAX_RANGE_DAYS = 31;
const scopeSchema = z
  .object({ storeId: objectId('storeId'), from: day, to: day.optional() })
  .transform((v) => {
    const to = v.to ?? v.from;
    return v.from <= to ? { ...v, to } : { ...v, from: to, to: v.from };
  })
  .refine((v) => (Date.parse(v.to) - Date.parse(v.from)) / 86_400_000 < MAX_RANGE_DAYS, {
    path: ['to'],
    message: `At most ${MAX_RANGE_DAYS} days`,
  });
const productsSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
});

router.get('/products', async (req, res) => {
  const scope = parse(scopeSchema, req.query);
  const { page, pageSize } = parse(productsSchema, req.query);
  const out = await repo.qcrApp.products({ ...scope, userId: req.appUser.userId, page, pageSize });
  res.json({ items: out.items, total: out.total, page, pageSize, captureCount: out.captureCount });
});

router.get('/count', async (req, res) => {
  const scope = parse(scopeSchema, req.query);
  const { total, captureCount } = await repo.qcrApp.products({ ...scope, userId: req.appUser.userId, page: 1, pageSize: 0 });
  res.json({ captureCount, total });
});

export default router;

import { z } from 'zod';
import { toISODate } from './status.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (v) => ISO.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && toISODate(new Date(`${v}T00:00:00Z`)) === v;

// Mirrors frontend utils/validation.ts. Few rules (photo can be odd / misprinted):
// dates = any real date, batch = free text, MRP = any number. '' / null = "not on image".
const blank = (schema) => z.union([z.literal(''), schema]);
export const metadataSchema = z
  .object({
    mfgDate: blank(z.string().refine(isDate, 'Enter a valid date')),
    expiryDate: blank(z.string().refine(isDate, 'Enter a valid date')),
    batchNumber: z.string().trim().max(100, 'Max 100 characters'),
    mrp: z.number().finite('Enter a number').min(0, 'Cannot be negative').max(10_000_000, 'Amount too large').nullable(),
  })
  .strict();

export const updateBodySchema = z.object({ metadata: metadataSchema }).strict();

/** Invalid data (bad photo / no photo or video / not for this project). invalid false = undo. Reason optional. */
export const INVALID_REASONS = ['bad_photo', 'blurred', 'low_light', 'no_media'];
export const invalidBodySchema = z.object({ invalid: z.boolean(), reason: z.enum(INVALID_REASONS).nullish() }).strict();

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email'),
  password: z.string().min(1, 'Password is required'),
});

/** New password rule (set by NHQ + own change). Mirrors frontend utils/validation.ts. */
export const newPassword = z
  .string()
  .min(8, 'At least 8 characters')
  .max(100, 'At most 100 characters')
  .regex(/[A-Za-z]/, 'Add at least one letter')
  .regex(/[0-9]/, 'Add at least one number');

export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1, 'Enter your current password'), newPassword })
  .strict()
  .refine((v) => v.currentPassword !== v.newPassword, { path: ['newPassword'], message: 'New password must be different' });

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine(isDate, 'Invalid date');

/** Optional IST day range. to defaults to from; swapped if reversed. */
const withRange = (schema) =>
  schema
    .extend({ from: day.optional(), to: day.optional() })
    .transform((v) => {
      if (!v.from && !v.to) return { ...v, from: undefined, to: undefined };
      const a = v.from ?? v.to;
      const b = v.to ?? v.from;
      return a <= b ? { ...v, from: a, to: b } : { ...v, from: b, to: a };
    });

const listBase = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(15).default(15), // UI shows 15 per page
  q: z.string().trim().max(100).optional().default(''),
  status: z.enum(['all', 'ok', 'near_expiry', 'expired']).optional().default('all'),
  // Scope filter. client = environment.client_name.
  client: z.string().trim().max(100).optional(),
  // Drill-down. NONE_KEY = missing value.
  ean: z.string().trim().max(100).optional(),
  batch: z.string().trim().max(100).optional(),
  // GRN filter: show only captures with client-submitted changed data.
  grnEdited: z.string().optional().transform((v) => v === 'true' || v === '1'),
  // Filters button: SDK changed a value / GRN uploaded / approved automatically.
  sdkEdited: z.string().optional().transform((v) => v === 'true' || v === '1'),
  grnUpdated: z.string().optional().transform((v) => v === 'true' || v === '1'),
  autoApproved: z.string().optional().transform((v) => v === 'true' || v === '1'),
  // Marked "Invalid data" by a person.
  invalid: z.string().optional().transform((v) => v === 'true' || v === '1'),
  // With invalid: only this reason ('none' = marked without a reason).
  reason: z.enum([...INVALID_REASONS, 'none']).optional(),
  // "Left to do" toggle: captures nobody finished yet (add sdkEdited for only those).
  todo: z.string().optional().transform((v) => v === 'true' || v === '1'),
  // Approved filter: only captures approved (Model / GRN / edited).
  approved: z.string().optional().transform((v) => v === 'true' || v === '1'),
});
export const listQuerySchema = withRange(listBase);

/** Edit-stats drill-down: changed field ('any' = any field) + optional annotator. */
const EDIT_KEYS = ['batch', 'mrp', 'mfd', 'expiry', 'any'];
const editBase = listBase.extend({
  changed: z.enum(EDIT_KEYS),
  editor: z.string().trim().max(200).optional(),
});
export const editedQuerySchema = withRange(editBase);

/** Prev/next: list filter, or edited filter when `changed` present. */
export const neighborsQuerySchema = withRange(editBase.partial({ changed: true }));

/** Sentinel for "no EAN" / "no batch" groups. */
export const NONE_KEY = '__none__';

/** Edit stats: capture-day range (omitted = all dates) + client. detail=1 → per-image rows (CSV). */
export const statsQuerySchema = withRange(
  z.object({
    client: z.string().trim().max(100).optional(),
    detail: z.enum(['0', '1']).optional().transform((v) => v === '1'),
  }),
);

export const daysQuerySchema = z.object({
  from: day,
  to: day,
  client: z.string().trim().max(100).optional(),
});

/** Parse or throw 400 with field errors. */
export function parse(schema, data) {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  const fields = {};
  for (const i of r.error.issues) fields[i.path.join('.') || '_'] ??= i.message;
  const err = new Error(Object.values(fields)[0] || 'Invalid request');
  err.status = 400;
  err.details = fields;
  throw err;
}

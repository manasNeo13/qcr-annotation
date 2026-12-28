/**
 * Where captures live.
 *   Normal:          metadata (scans) + session_results (values), row = request_id.
 *   PD = true:       backup copy in `prod_data` (temporary). One doc = scan + values, no metadata docs.
 *                    Row = env_id, several docs → latest created_at. Everything the dashboard writes (values, flags,
 *                    approval, invalid, GRN, split owner) goes into ONE sub-object, `dashboard_edited`;
 *                    the original fields are never changed.
 */

/** Temporary switch (2026-12-28). false = back to normal metadata + session_results. */
export const PD = true;
/** Collection holding scans / holding values. */
export const SCANS = PD ? 'prod_data' : 'metadata';
export const RESULTS = PD ? 'prod_data' : 'session_results';
/** Saved summaries: own collections for the backup → numbers never mix. */
export const summaryName = (name) => (PD ? `${name}_prod_data` : name);

const BOX = 'dashboard_edited';
/** Old field name → name inside dashboard_edited (dashboard values: dashboard_edited.values). */
const inner = (k) => (k === 'dashboard_edited_values' ? 'values' : k);
/** DB path of a dashboard-written field. */
export const dash = (k) => (PD ? `${BOX}.${inner(k)}` : k);
/** { field: x } → same with DB paths ($set / $unset / filters / projections). */
export const dashed = (o) => (PD ? Object.fromEntries(Object.entries(o).map(([k, v]) => [dash(k), v])) : o);
/** Filter for the result doc of a picked scan (prod_data: scan id = its own _id). */
export const resultOf = (scanId) => (PD ? { _id: scanId } : { metadata_id: scanId });

/** prod_data doc → the shape the rest of the code reads (dashboard fields on top level, metadata names). */
export function flat(d) {
  if (!PD || !d) return d;
  const { [BOX]: box, ...rest } = d;
  const { values, ...flags } = box ?? {};
  return {
    ...rest,
    ...flags,
    ...(values ? { dashboard_edited_values: values } : {}),
    ...(rest.created_at ? { started_at: rest.created_at } : {}),
    ...(rest.client_name !== undefined ? { client: rest.client_name } : {}),
    ...(flags.edited_at ? { updated_at: flags.edited_at, edited: true } : {}),
  };
}

/** Same as flat(), inside an aggregation, for doc at `path` ("$pick.d") → the `sr` object rowStages reads. */
const FLAGS = [
  'metadata_status', 'grn_status', 'typed_status', 'approval', 'grn', 'store_code',
  'is_invalid', 'invalid_reason', 'invalid_by', 'invalid_at',
];
export const srExpr = (path) => ({
  predicted: `${path}.predicted`,
  edited_values: `${path}.edited_values`,
  streaming_url: `${path}.streaming_url`,
  dashboard_edited_values: `${path}.${BOX}.values`,
  edited: { $or: [{ $eq: [`${path}.edited`, true] }, { $ne: [{ $ifNull: [`${path}.${BOX}.edited_at`, null] }, null] }] },
  edited_by: { $ifNull: [`${path}.${BOX}.edited_by`, `${path}.edited_by`] },
  updated_at: { $ifNull: [`${path}.${BOX}.edited_at`, `${path}.updated_at`] },
  ...Object.fromEntries(FLAGS.map((k) => [k, `${path}.${BOX}.${k}`])),
});

/** Backup copies of the scan folders: everything before the date is replaced, the rest of the path stays. */
const STREAM_BASE = 'https://qcrstorage.blob.core.windows.net/qcr-prod/reliance-scan-data/';
export function streamUrl(url) {
  if (!url) return null;
  if (!PD) return String(url);
  const m = /\/(\d{4}-\d{2}-\d{2}\/.*)$/.exec(String(url));
  return m ? STREAM_BASE + m[1] : null;
}

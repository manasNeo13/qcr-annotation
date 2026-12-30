/**
 * What is one row (list, stats, accuracy, split team, live)? Everything comes from session_results (2026-12-30).
 *   Row = one session_results doc that is NOT a retake (is_recapture ≠ true). Row id = its _id, day = its created_at.
 *         → dashboard total of a day = countDocuments({ created_at: <that IST day>, is_recapture: { $ne: true } }).
 *   Retake (is_recapture true) = never a row. It belongs to the closest earlier row with the same env_id + client;
 *         that row shows the values of its latest retake ("Recaptured").
 *         No earlier row → shown nowhere.
 * env_id is NOT unique per row: the same id can come back on another item.
 * The retake rule exists twice: ownRetake (mongo.js, aggregation) and baseOf (here, JS). Keep them the same.
 */
import { ObjectId } from 'mongodb';

/** session_results filter: rows only, no retakes. */
export const ROWS_ONLY = { is_recapture: { $ne: true } };
export const isRetake = (d) => d.is_recapture === true;

/** Row ids (text from the browser) → ObjectIds; anything else (old links) dropped. */
export const toIds = (keys) => keys.filter((k) => /^[0-9a-f]{24}$/i.test(String(k))).map((k) => new ObjectId(String(k)));

const ms = (d) => (d.created_at instanceof Date ? d.created_at.getTime() : NaN);

/** The row a retake belongs to: closest earlier row of the same env_id + client. rows = row docs of that env_id. */
export function baseOf(retake, rows) {
  let best = null;
  for (const r of rows) {
    if (isRetake(r) || r.env_id !== retake.env_id || (r.client_name ?? null) !== (retake.client_name ?? null)) continue;
    if (!(ms(r) <= ms(retake))) continue;
    if (!best || ms(r) > ms(best) || (ms(r) === ms(best) && String(r._id) > String(best._id))) best = r;
  }
  return best;
}

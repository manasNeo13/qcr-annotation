/**
 * What is one row (list, stats, accuracy, split team, live)?
 *   Reliance      → one row per env_id. Retakes share the env_id → latest scan (started_at) is shown.
 *                   Its request ids are not usable as a key: one id can sit on thousands of captures.
 *   Other clients → one row per request_id (retake first, then latest started_at).
 *   No request_id → env_id (old captures).
 * The rule exists three times (JS, aggregation, find filter): keep them the same.
 */

/** metadata.client / session_results.client_name of Reliance (also "reliance-…"). */
const RELIANCE = /^\s*reliance/i;
export const isReliance = (client) => RELIANCE.test(String(client ?? ''));

const blank = (v) => v == null || v === '';

/** Row key of a metadata / session_results doc. Needs env_id, request_id and client / client_name loaded. */
export const rowKeyOf = (d) => (isReliance(d.client ?? d.client_name) || blank(d.request_id) ? (d.env_id ?? null) : String(d.request_id));

/** Same tests inside an aggregation on metadata. */
export const IS_RELIANCE = {
  $regexMatch: { input: { $convert: { input: '$client', to: 'string', onError: '', onNull: '' } }, regex: '^\\s*reliance', options: 'i' },
};
export const ROW_KEY = {
  $cond: [{ $or: [IS_RELIANCE, { $in: [{ $ifNull: ['$request_id', ''] }, ['']] }] }, '$env_id', { $toString: '$request_id' }],
};
/** First sort field of "which scan is shown": retake flag, except Reliance (time only). */
export const TAKE_RANK = { $cond: [{ $and: [{ $not: [IS_RELIANCE] }, { $ifNull: ['$is_recapture', false] }] }, 1, 0] };

/** Same order in JS: is scan a shown instead of scan b? */
export function betterTake(a, b) {
  const rank = (d) => (!isReliance(d.client) && d.is_recapture ? 1 : 0);
  const time = (d) => new Date(d.started_at).getTime() || 0;
  return rank(a) !== rank(b) ? rank(a) > rank(b) : time(a) > time(b);
}

/** metadata docs of these row keys. */
export const docsOfKeys = (keys) => ({
  $or: [
    { env_id: { $in: keys }, client: RELIANCE },
    { request_id: { $in: keys }, client: { $not: RELIANCE } },
    { env_id: { $in: keys }, request_id: { $in: [null, ''] } },
  ],
});
/** metadata docs of one row; d = any doc of it (keeps the request id's stored type). */
export const docsOfKey = (key, d) => {
  if (isReliance(d?.client ?? d?.client_name)) return { env_id: key, client: RELIANCE };
  if (!blank(d?.request_id)) return { request_id: d.request_id, client: { $not: RELIANCE } };
  return { env_id: key, request_id: { $in: [null, ''] } };
};
/** Filter part: Reliance docs only. */
export const RELIANCE_DOCS = { client: RELIANCE };

import jwt from 'jsonwebtoken';
import { HttpError } from '../lib/httpError.js';

/**
 * Auth for the neo_QA app routes (/api/qcr-app). Login + token renewal stay in the neo_QA backend;
 * here we only VERIFY the access token it issued, with the SAME secret (HS256).
 *
 * Set QCR_APP_TOKEN_SECRET in backend/.env to the neo_QA ACCESS_TOKEN_SECRET. If that backend never
 * set one, it signs with a known hardcoded default (below) — so we fall back to the same default,
 * or nothing it signs would verify. Once they set a real secret, set the same value here; no code change.
 *
 * Token claims (neo_QA generateAccessToken): userId (user _id), user_id, email, category, phone.
 * The app's login (/auth/login-with-store-azorte) gives a 30-day token; it renews via /auth/refresh-azorte. On an expired token we send
 * 401 { code: 'TOKEN_EXPIRED' } — the exact shape their app already handles.
 */
const NEO_QA_DEFAULT_SECRET = 'your-access-token-secret-key-change-in-production';
const SECRET = process.env.QCR_APP_TOKEN_SECRET || NEO_QA_DEFAULT_SECRET;

let warned = false;
if (!process.env.QCR_APP_TOKEN_SECRET && !warned) {
  warned = true;
  console.warn(
    '[qcr-app] QCR_APP_TOKEN_SECRET is not set — verifying app tokens with the neo_QA hardcoded default. ' +
      'Anyone who knows that default can forge tokens. Set QCR_APP_TOKEN_SECRET in backend/.env to the real secret.',
  );
}

/** Verify the neo_QA access token. Sets req.appUser = { userId, email, category }. 401 otherwise. */
export function requireAppToken(req, _res, next) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) return next(new HttpError(401, 'No access token provided'));
  let p;
  try {
    p = jwt.verify(token, SECRET, { algorithms: ['HS256'] });
  } catch (e) {
    if (e.name === 'TokenExpiredError') {
      const err = new HttpError(401, 'Access token expired');
      err.code = 'TOKEN_EXPIRED'; // app's renewal logic keys off this
      return next(err);
    }
    return next(new HttpError(401, 'Invalid access token'));
  }
  // userId is always the user's Mongo _id (24-hex); reject anything else so the DB lookup can't throw.
  if (!/^[a-f0-9]{24}$/i.test(String(p.userId || ''))) return next(new HttpError(401, 'Invalid access token'));
  // reportStores: only on the short report token trends signs for the Azorte store report (store _ids the
  // user may read there); null on ordinary app tokens.
  const reportStores = Array.isArray(p.report_stores) ? p.report_stores.map(String) : null;
  req.appUser = { userId: String(p.userId), email: p.email, category: p.category, reportStores };
  next();
}

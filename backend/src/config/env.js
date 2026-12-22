import 'dotenv/config';
import crypto from 'node:crypto';

/**
 * Values from .env: MONGODB_URI, JWT_SECRET (required in production) + 3 Azure storage keys.
 * Everything else is fixed here (PORT may be overridden by the host, e.g. Docker).
 * No MONGODB_URI → in-memory demo data (login annotator@neoqcr.com / demo).
 */
const MONGODB_URI = process.env.MONGODB_URI || '';

/** "qcr", "/qcr/", "/qcr" → "/qcr"; "", "/" → "" */
function normalizeBasePath(p = '') {
  const trimmed = p.trim().replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}` : '';
}

const JWT_SECRET_MIN_LENGTH = 32;

/**
 * Token signing key. Production must set JWT_SECRET (random, separate from MONGODB_URI) —
 * changing it signs everyone out once.
 * Fallbacks (so a deploy with an old .env still runs, with a loud warning):
 *   - MONGODB_URI without JWT_SECRET → legacy key derived from the URI. Anyone who has seen the URI
 *     can forge sessions, so this is temporary.
 *   - No URI (memory demo) → random per start.
 */
function resolveJwtSecret() {
  const secret = (process.env.JWT_SECRET || '').trim();
  if (secret) {
    if (secret.length < JWT_SECRET_MIN_LENGTH) {
      console.warn(`[security] JWT_SECRET is shorter than ${JWT_SECRET_MIN_LENGTH} characters — use a longer random value.`);
    }
    return secret;
  }
  if (!MONGODB_URI) return crypto.randomBytes(32).toString('hex');
  console.warn(
    '[security] JWT_SECRET is not set — falling back to a key derived from MONGODB_URI. ' +
      'Anyone with the database URI could forge sign-in tokens. Set JWT_SECRET in backend/.env.',
  );
  return crypto.createHash('sha256').update(`qcr-annotation:jwt:${MONGODB_URI}`).digest('hex');
}

export const env = {
  PORT: Number(process.env.PORT) || 4000,
  // URL prefix the app is hosted under, e.g. "/qcr" → neophyte.ril.com/qcr. Empty = served at root.
  BASE_PATH: normalizeBasePath(process.env.BASE_PATH),
  DATA_SOURCE: MONGODB_URI ? 'mongo' : 'memory',
  MONGODB_URI, // DB name taken from the URI path (e.g. /neo-icr)
  JWT_SECRET: resolveJwtSecret(),
  // Idle timeout: token lives 8h, renewed on activity (see middleware/auth.js) → only 8h of no API calls logs out.
  JWT_EXPIRES_IN: '8h',
  JWT_RENEW_AFTER_S: 5 * 60, // re-issue at most every 5 min
  // Account lockout (progressive, auto-unlocks): the LOGIN_MAX_ATTEMPTS-th wrong password locks for the 1st step,
  // each further wrong password (after that lock ends) locks for the next step; the last step repeats.
  // Counter restarts once there's been no wrong password for LOGIN_WINDOW_MS.
  LOGIN_MAX_ATTEMPTS: 5,
  LOGIN_LOCK_STEPS_MS: [30_000, 60_000, 5 * 60_000, 15 * 60_000], // 30 s → 1 min → 5 min → 15 min
  LOGIN_WINDOW_MS: 60 * 60_000,
  AZURE_STORAGE_ACCOUNT: process.env.AZURE_STORAGE_ACCOUNT || '',
  AZURE_STORAGE_KEY: process.env.AZURE_STORAGE_KEY || '',
  AZURE_STORAGE_CONTAINER: process.env.AZURE_STORAGE_CONTAINER || '',
  SAS_TTL_MINUTES: 10,
  // Heavy extras paused for prod speed (2026-12-22): prev/next lookup, number jump, live updates,
  // background daily-stats warmup. ENABLE_EXTRAS=1 in .env turns them back on.
  EXTRAS_ON: process.env.ENABLE_EXTRAS === '1',
};

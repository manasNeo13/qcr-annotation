import { Router } from 'express';
import { HttpError } from '../lib/httpError.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { changePasswordSchema, loginSchema, parse } from '../lib/validation.js';
import { requireAuthAllowPending, signToken } from '../middleware/auth.js';
import { accessOf } from '../middleware/permissions.js';
import { env } from '../config/env.js';
import { repo } from '../repos/index.js';

const router = Router();
// Equalise timing when user missing.
const DUMMY_HASH = `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`;
export const ACCOUNT_LOCKED_CODE = 'ACCOUNT_LOCKED';

export const WRONG_PASSWORD_CODE = 'WRONG_PASSWORD';

const steps = env.LOGIN_LOCK_STEPS_MS;
/** Lock length after the count-th wrong password (count ≥ LOGIN_MAX_ATTEMPTS). */
const lockMsFor = (count) => steps[Math.min(Math.max(count - env.LOGIN_MAX_ATTEMPTS, 0), steps.length - 1)];
const waitText = (ms) => {
  const secs = Math.max(1, Math.ceil(ms / 1000));
  const mins = Math.ceil(secs / 60);
  return secs < 60 ? `${secs} second${secs === 1 ? '' : 's'}` : `${mins} minute${mins === 1 ? '' : 's'}`;
};

/** count = wrong passwords so far → login page shows countdown + how long the next lock would be. */
function lockedError(until, count = env.LOGIN_MAX_ATTEMPTS) {
  const ms = until.getTime() - Date.now();
  const e = new HttpError(429, `Too many failed sign-in attempts. Account locked — try again in ${waitText(ms)} or contact admin.`);
  e.code = ACCOUNT_LOCKED_CODE;
  e.login = { retryAfter: Math.max(1, Math.ceil(ms / 1000)), nextLock: waitText(lockMsFor(count + 1)) };
  return e;
}

/** Wrong password, count = wrong tries so far (below the limit). */
function wrongError(count) {
  const left = Math.max(env.LOGIN_MAX_ATTEMPTS - count, 0);
  const lock = waitText(lockMsFor(env.LOGIN_MAX_ATTEMPTS));
  const e = new HttpError(
    401,
    `Invalid email or password. ${left} ${left === 1 ? 'try' : 'tries'} left before sign-in is locked for ${lock}.`,
  );
  e.code = WRONG_PASSWORD_CODE;
  e.login = { attemptsLeft: left, maxAttempts: env.LOGIN_MAX_ATTEMPTS, lockFor: lock };
  return e;
}

/**
 * Unknown emails get the same "tries left" / lock answers (kept in memory only), so the login page
 * never tells whether an account exists.
 */
const ghosts = new Map(); // email → { count, last, lockedUntil }
function ghostFail(email) {
  const now = Date.now();
  if (ghosts.size > 10_000) ghosts.clear();
  const g = ghosts.get(email);
  const count = g && now - g.last < env.LOGIN_WINDOW_MS ? g.count + 1 : 1;
  const lockedUntil = count >= env.LOGIN_MAX_ATTEMPTS ? new Date(now + lockMsFor(count)) : null;
  ghosts.set(email, { count, last: now, lockedUntil });
  return { count, lockedUntil };
}
const ghostLock = (email) => {
  const g = ghosts.get(email);
  return g?.lockedUntil && g.lockedUntil > new Date() ? g : null;
};

/**
 * Sign-in event → audit log, in the background: never awaited, never throws, so a slow or failing
 * audit write can't block or break sign-in. `who` = { id, name } of the account, or null (no matching account).
 * Same entry shape as admin changes; details go in `changes` as { field: { from: null, to } }. No passwords.
 */
function logAuth(req, action, who, email, details = {}) {
  const changes = { ...details, ip: req.ip || null, device: String(req.get('user-agent') || '').slice(0, 256) || null };
  const entry = {
    by: who ? { id: who.id, name: who.name } : { id: null, name: email },
    action,
    target: { type: 'user', id: who?.id ?? '', name: who?.name ?? email },
    changes: Object.fromEntries(Object.entries(changes).filter(([, v]) => v != null).map(([k, v]) => [k, { from: null, to: v }])),
  };
  Promise.resolve()
    .then(() => repo.users.logAuthEvent(entry))
    .catch((e) => console.warn(`[audit] ${action} not logged: ${e.message}`));
}

router.post('/login', async (req, res) => {
  const { email, password } = parse(loginSchema, req.body ?? {});
  let user;
  try {
    user = await repo.users.findForLogin(email);
  } catch (e) {
    if (e.status === 409) logAuth(req, 'login.failed', null, email, { reason: 'Email used by multiple accounts' });
    throw e;
  }

  // Locked → reject before checking the password, so a correct guess during the lock reveals nothing.
  if (user?.lockedUntil && user.lockedUntil > new Date()) {
    await verifyPassword(password, DUMMY_HASH); // same timing as a normal attempt
    logAuth(req, 'login.blocked', user, email, { reason: 'Account locked', lockedUntil: user.lockedUntil.toISOString() });
    throw lockedError(user.lockedUntil, user.failedLoginCount);
  }
  const ghost = !user && ghostLock(email);
  if (ghost) {
    await verifyPassword(password, DUMMY_HASH);
    throw lockedError(ghost.lockedUntil, ghost.count);
  }

  const ok = await verifyPassword(password, user?.passwordHash || DUMMY_HASH);
  if (!user || !ok) {
    if (user) {
      const { lockedUntil, count } = await repo.users.recordFailedLogin(user.id);
      if (lockedUntil) {
        // this attempt hit the limit
        logAuth(req, 'login.locked', user, email, { reason: 'Too many wrong passwords', lockedUntil: lockedUntil.toISOString() });
        throw lockedError(lockedUntil, count);
      }
      logAuth(req, 'login.failed', user, email, { reason: 'Wrong password' });
      throw wrongError(count);
    }
    logAuth(req, 'login.failed', null, email, { reason: 'No account for this email' });
    const g = ghostFail(email);
    if (g.lockedUntil) throw lockedError(g.lockedUntil, g.count);
    throw wrongError(g.count);
  }
  if (user.failedLoginCount || user.lockedUntil) await repo.users.clearFailedLogins(user.id);
  if (!user.active) {
    logAuth(req, 'login.disabled', user, email, { reason: 'Account inactive' });
    throw new HttpError(403, 'Account disabled — contact admin');
  }
  const publicUser = { id: user.id, name: user.name, email: user.email };
  const mustChangePassword = !!user.mustChangePassword;
  logAuth(req, 'login.success', user, email);
  res.json({ token: signToken({ ...publicUser, role: user.role, mustChangePassword }), user: publicUser, mustChangePassword });
});

/** Current user + role + permissions + clients (fresh from DB → admin edits apply without re-login). */
router.get('/me', requireAuthAllowPending, async (req, res) =>
  res.json({ ...req.user, ...(await accessOf(req.user)), mustChangePassword: req.user.mustChangePassword }),
);

/** Change own password (also the forced change after a temporary password). Returns a fresh token. */
router.post('/password', requireAuthAllowPending, async (req, res) => {
  const { currentPassword, newPassword } = parse(changePasswordSchema, req.body ?? {});
  const me = { id: req.user.id, name: req.user.name || req.user.email };
  const hash = await repo.users.passwordHashOf(req.user.id);
  if (!hash || !(await verifyPassword(currentPassword, hash))) {
    logAuth(req, 'password.failed', me, req.user.email, { reason: 'Wrong current password' });
    throw new HttpError(400, 'Current password is wrong', { currentPassword: 'Current password is wrong' });
  }
  await repo.users.setOwnPassword(req.user.id, await hashPassword(newPassword));
  logAuth(req, 'password.change', me, req.user.email, req.user.mustChangePassword ? { reason: 'Replaced temporary password' } : {});
  const user = { id: req.user.id, name: req.user.name, email: req.user.email, role: req.user.role, mustChangePassword: false };
  res.json({ token: signToken(user) });
});

export default router;

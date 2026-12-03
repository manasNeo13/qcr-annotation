import { Router } from 'express';
import { HttpError } from '../lib/httpError.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { changePasswordSchema, loginSchema, parse } from '../lib/validation.js';
import { requireAuthAllowPending, signToken } from '../middleware/auth.js';
import { accessOf } from '../middleware/permissions.js';
import { repo } from '../repos/index.js';

const router = Router();
// Equalise timing when user missing.
const DUMMY_HASH = `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`;
export const ACCOUNT_LOCKED_CODE = 'ACCOUNT_LOCKED';

function lockedError(until) {
  const secs = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000));
  const mins = Math.ceil(secs / 60);
  const wait = secs < 60 ? `${secs} second${secs === 1 ? '' : 's'}` : `${mins} minute${mins === 1 ? '' : 's'}`;
  const e = new HttpError(429, `Too many failed sign-in attempts. Account locked — try again in ${wait} or contact admin.`);
  e.code = ACCOUNT_LOCKED_CODE;
  return e;
}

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
    throw lockedError(user.lockedUntil);
  }

  const ok = await verifyPassword(password, user?.passwordHash || DUMMY_HASH);
  if (!user || !ok) {
    if (user) {
      const { lockedUntil } = await repo.users.recordFailedLogin(user.id);
      if (lockedUntil) {
        // this attempt hit the limit
        logAuth(req, 'login.locked', user, email, { reason: 'Too many wrong passwords', lockedUntil: lockedUntil.toISOString() });
        throw lockedError(lockedUntil);
      }
      logAuth(req, 'login.failed', user, email, { reason: 'Wrong password' });
    } else {
      logAuth(req, 'login.failed', null, email, { reason: 'No account for this email' });
    }
    throw new HttpError(401, 'Invalid email or password');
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

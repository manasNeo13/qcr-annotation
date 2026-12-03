import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import VisibilityIcon from '@mui/icons-material/VisibilityOutlined';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOffOutlined';
import { ApiError, USE_MOCK, type LoginLimit } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { loginSchema, type LoginFormValues } from '../utils/validation';
import '../styles/auth.css';

const Wordmark = () => (
  <div className="nq-wordmark">
    Neo<em>QCR</em>
  </div>
);

export default function LoginPage() {
  const { login, isAuthenticated } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: { pathname: string } } | null)?.from?.pathname || '/documents';
  const [showPw, setShowPw] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [limit, setLimit] = useState<LoginLimit | null>(null); // tries left (wrong password)
  const [lockEnd, setLockEnd] = useState<number | null>(null); // ms time the lock ends
  const [nextLock, setNextLock] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const lockLeft = lockEnd ? Math.max(0, Math.ceil((lockEnd - now) / 1000)) : 0;
  const locked = lockLeft > 0;

  // Tick the countdown; clear the lock message when it ends.
  useEffect(() => {
    if (!lockEnd) return;
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= lockEnd) {
        setLockEnd(null);
        setServerError(null);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [lockEnd]);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<LoginFormValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: USE_MOCK ? { email: 'annotator@neoqcr.com', password: 'demo' } : { email: '', password: '' },
  });

  if (isAuthenticated) return <Navigate to={from} replace />;

  const onSubmit = async (v: LoginFormValues) => {
    if (locked) return;
    setServerError(null);
    setLimit(null);
    try {
      await login(v.email, v.password);
      navigate(from, { replace: true });
    } catch (e) {
      const login = e instanceof ApiError ? e.login : undefined;
      if (e instanceof ApiError && e.code === 'ACCOUNT_LOCKED' && login?.retryAfter) {
        setNow(Date.now());
        setLockEnd(Date.now() + login.retryAfter * 1000);
        setNextLock(login.nextLock ?? null);
        setServerError('Too many wrong passwords. Sign-in is locked for a short time.');
      } else if (e instanceof ApiError && e.code === 'WRONG_PASSWORD' && login) {
        setLimit(login);
        setServerError('Wrong email or password.');
      } else {
        setServerError(e instanceof Error ? e.message : 'Login failed');
      }
    }
  };
  const clock = `${Math.floor(lockLeft / 60)}:${String(lockLeft % 60).padStart(2, '0')}`;

  return (
    <div className="nq">
      <main className="nq-auth-form">
        <div className="nq-card">
          <Wordmark />
          <span className="nq-eyebrow"><span className="nq-signal" /> QCR Annotation</span>
          <h2>Sign in</h2>
          <p className="nq-sub">Use your NeoQCR account to continue.</p>

          {serverError && (
            <div className="nq-alert" role="alert">
              {serverError}
              {locked && (
                <div className="nq-alert-sub">
                  Try again in <b>{clock}</b>, or contact admin.
                  {nextLock && <> Another wrong password after that locks it for {nextLock}.</>}
                </div>
              )}
              {!locked && limit?.attemptsLeft != null && (
                <div className="nq-alert-sub">
                  You used 1 of your tries. <b>{limit.attemptsLeft} {limit.attemptsLeft === 1 ? 'try' : 'tries'} left</b>
                  {limit.lockFor ? <> before sign-in is locked for {limit.lockFor}.</> : '.'}
                </div>
              )}
            </div>
          )}

          <form onSubmit={handleSubmit(onSubmit)} noValidate>
            <div className="nq-field">
              <label className="nq-label" htmlFor="email">Email</label>
              <input
                id="email"
                type="email"
                autoComplete="username"
                className={`nq-input${errors.email ? ' err' : ''}`}
                aria-invalid={!!errors.email}
                aria-describedby={errors.email ? 'email-err' : undefined}
                {...register('email')}
              />
              {errors.email && <span id="email-err" className="nq-ferr">{errors.email.message}</span>}
            </div>

            <div className="nq-field">
              <label className="nq-label" htmlFor="password">Password</label>
              <div className="nq-pw">
                <input
                  id="password"
                  type={showPw ? 'text' : 'password'}
                  autoComplete="current-password"
                  className={`nq-input${errors.password ? ' err' : ''}`}
                  aria-invalid={!!errors.password}
                  aria-describedby={errors.password ? 'pw-err' : undefined}
                  {...register('password')}
                />
                <button
                  type="button"
                  className="nq-pw-toggle"
                  onClick={() => setShowPw((s) => !s)}
                  aria-label={showPw ? 'Hide password' : 'Show password'}
                >
                  {showPw ? <VisibilityOffIcon fontSize="small" /> : <VisibilityIcon fontSize="small" />}
                </button>
              </div>
              {errors.password && <span id="pw-err" className="nq-ferr">{errors.password.message}</span>}
            </div>

            <button type="submit" className="nq-btn nq-btn-primary nq-btn-block" disabled={isSubmitting || locked}>
              {isSubmitting ? <span className="nq-spin" aria-label="Signing in" /> : locked ? `Locked · ${clock}` : 'Sign in'}
            </button>
          </form>

          {USE_MOCK && (
            <div className="nq-demo">
              <b>Demo mode.</b> Any email and password will sign you in.
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

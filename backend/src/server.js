import cors from 'cors';
import helmet from 'helmet';
import { RENEW_HEADER } from './middleware/auth.js';
import { apiLimiter, loginLimiter } from './middleware/rateLimit.js';
import { ipAllowlist } from './middleware/ipAllowlist.js';
import adminRouter from './routes/admin.js';
import securityRouter from './routes/security.js';
import alertsRouter from './routes/alerts.js';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { env } from './config/env.js';
import { repo } from './repos/index.js';
import authRouter from './routes/auth.js';
import documentsRouter from './routes/documents.js';
import healthRouter from './routes/health.js';
import liveRouter from './routes/live.js';
import plotsRouter from './routes/plots.js';
import uploadRouter from './routes/upload.js';
import { closeAll as closeLive } from './services/live.js';
import { sasConfigured } from './services/sas.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// ── IP allowlist — checked before every route ─────────────────────────────
// ALLOWED_IPS env var (comma-separated IPs / CIDR ranges). Absent = allow all.
app.use(ipAllowlist);

// ── Security headers ──────────────────────────────────────────────────────
// Azure Blob domain for signed image URLs (empty string = not configured → omitted from CSP).
const azureImgSrc = env.AZURE_STORAGE_ACCOUNT
  ? [`https://${env.AZURE_STORAGE_ACCOUNT}.blob.core.windows.net`]
  : [];

app.use(
  helmet({
    // Content-Security-Policy — locks down what the browser is allowed to load.
    // style-src includes 'unsafe-inline': MUI / Emotion injects CSS at runtime (no way around this without nonces).
    // img-src includes blob: (canvas thumbnails) and Azure Blob for signed product images.
    // frame-ancestors 'none' replaces X-Frame-Options: DENY (both are set by helmet).
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:', ...azureImgSrc],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    // HSTS: tell browsers to only ever use HTTPS for 1 year (reverse proxy terminates TLS).
    strictTransportSecurity: {
      maxAge: 365 * 24 * 60 * 60,
      includeSubDomains: true,
      preload: true,
    },
    // COEP off: app loads images from Azure Blob (cross-origin); require-corp would block them
    // unless every Azure response carried Cross-Origin-Resource-Policy headers.
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    // X-Frame-Options: DENY — belt-and-suspenders alongside CSP frame-ancestors for older browsers.
    frameguard: { action: 'deny' },
    // X-Content-Type-Options: nosniff, X-DNS-Prefetch-Control: off, etc. enabled by default.
  }),
);

app.use(cors({ exposedHeaders: [RENEW_HEADER] })); // Bearer-token auth, no cookies → any origin OK
app.use(express.json({ limit: '1mb' }));
// API = per-user, token-bearing data → never cache. A cached 304 replays an old X-Session-Token
// header, which the client stores as a "renewed" token → expired session right after login.
app.set('etag', false);

// Everything lives under BASE_PATH (e.g. /qcr when hosted at neophyte.ril.com/qcr; '' = root).
const base = express.Router();
base.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
base.use('/api', apiLimiter);
base.use('/api/health', healthRouter);
base.use('/api/auth/login', loginLimiter);
base.use('/api/auth', authRouter);
base.use('/api/documents', documentsRouter);
base.use('/api/admin', adminRouter);
base.use('/api/admin/security', securityRouter);
base.use('/api/live', liveRouter);
base.use('/api/alerts', alertsRouter);
base.use('/api/plots', plotsRouter);
base.use('/api/upload_client_revalidate_data', uploadRouter);

// Single-image deploy: serve the built frontend (set STATIC_DIR, e.g. in Docker) with SPA fallback.
if (process.env.STATIC_DIR && fs.existsSync(process.env.STATIC_DIR)) {
  const dir = path.resolve(process.env.STATIC_DIR);
  base.use('/assets', express.static(path.join(dir, 'assets'), { immutable: true, maxAge: '1y' }));
  base.use(express.static(dir, { index: false }));
  base.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
    res.set('Cache-Control', 'no-cache').sendFile(path.join(dir, 'index.html'));
  });
  if (env.BASE_PATH) app.get('/', (req, res) => res.redirect(`${env.BASE_PATH}/`));
}

app.use(env.BASE_PATH || '/', base);

app.use((req, res) => res.status(404).json({ message: 'Not found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err); res.status(status).json({
    message: status >= 500 ? 'Internal server error' : err.message || 'Request failed',
    ...(err.details && { errors: err.details }),
    ...(status < 500 && typeof err.code === 'string' && { code: err.code }),
    // Sign-in limits: tries left / lock countdown (login page).
    ...(status < 500 && err.login && { login: err.login }),
  });
});

await repo.init();
// Split team assigner: always on (new captures divided even when nobody has the site open).
const split = env.DATA_SOURCE === 'mongo' ? await import('./repos/split.js') : null;
await split?.startAssigner();
// Confidence alert worker: always on (alerts generated even when no browser is open).
const { startAlertWorker, stopAlertWorker } = await import('./services/alerts.js');
await startAlertWorker();
if (!sasConfigured) console.warn('[sas] Azure not configured — image refs returned unsigned');

const server = app.listen(env.PORT, '0.0.0.0', () => console.log(`API listening on :${env.PORT}`));

const shutdown = async (sig) => {
  console.log(`${sig} — shutting down`);
  closeLive();
  split?.stopAssigner();
  stopAlertWorker();
  server.close();
  await repo.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

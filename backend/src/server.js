import cors from 'cors';
import { RENEW_HEADER } from './middleware/auth.js';
import adminRouter from './routes/admin.js';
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
import qcrAppRouter from './routes/qcrApp.js';
import qcrReportRouter from './routes/qcrReport.js';
import uploadRouter from './routes/upload.js';
import { closeAll as closeLive } from './services/live.js';
import { sasConfigured } from './services/sas.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(cors({ exposedHeaders: [RENEW_HEADER] })); // Bearer-token auth, no cookies → any origin OK
app.use(express.json({ limit: '1mb' }));
// Request log: method, path, status, time taken, user. Health check (Docker, every 30s) left out.
app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  const url = req.originalUrl.slice(0, 300);
  if (url.includes('/api/health')) return next();
  let logged = false;
  const log = (aborted) => {
    if (logged) return;
    logged = true;
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const who = req.user?.email || req.user?.id || '-';
    const tag = ms >= 3000 ? ' SLOW' : '';
    console.log(`[api] ${req.method} ${url} ${aborted ? 'ABORTED' : res.statusCode} ${ms.toFixed(0)}ms user=${who}${tag}`);
  };
  res.on('finish', () => log(false));
  res.on('close', () => log(!res.writableFinished));
  next();
});
// API = per-user, token-bearing data → never cache. A cached 304 replays an old X-Session-Token
// header, which the client stores as a "renewed" token → expired session right after login.
app.set('etag', false);

// Everything lives under BASE_PATH (e.g. /qcr when hosted at neophyte.ril.com/qcr; '' = root).
const base = express.Router();
base.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
base.use('/api/health', healthRouter);
base.use('/api/auth', authRouter);
base.use('/api/documents', documentsRouter);
base.use('/api/admin', adminRouter);
base.use('/api/live', liveRouter);
base.use('/api/plots', plotsRouter);
base.use('/api/qcr-app', qcrAppRouter);
base.use('/api/qcr-report', qcrReportRouter);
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
  if (status >= 500) console.error(err);  res.status(status).json({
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
if (!sasConfigured) console.warn('[sas] Azure not configured — image refs returned unsigned');

const server = app.listen(env.PORT, '0.0.0.0', () => console.log(`API listening on :${env.PORT}`));

const shutdown = async (sig) => {
  console.log(`${sig} — shutting down`);
  closeLive();
  split?.stopAssigner();
  server.close();
  await repo.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

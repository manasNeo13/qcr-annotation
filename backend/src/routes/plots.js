import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router } from 'express';
import archiver from 'archiver';
import { z } from 'zod';
import { HttpError } from '../lib/httpError.js';
import { istDay } from '../lib/istDay.js';
import { parse } from '../lib/validation.js';
import { requireAuth } from '../middleware/auth.js';
import { accessOf } from '../middleware/permissions.js';
import { repo } from '../repos/index.js';
import { signBlobUrl, signedFrames } from '../services/sas.js';
import { COLUMN_KEYS, renderPlot } from '../services/plotImage.js';

/**
 * Plotted images (NHQ only), capture day range in IST:
 *   GET    /plots/count ?from&to&client&grnUpdated&grnEdited → { captures, stores: [{ code, count }], noStore, max }
 *   POST   /plots/jobs  ?…&columns=captured,grn,sdk,dash     → start background job → job status
 *   GET    /plots/jobs/current                                → caller's latest job (or null)
 *   GET    /plots/jobs/:id                                    → { status, total, done, failed, … }
 *   DELETE /plots/jobs/:id                                    → cancel / throw away
 *   GET    /plots/jobs/:id/file?key=…                         → finished ZIP (key = one-time secret, plain browser link)
 * Job keeps 12 images in progress at once (next starts as soon as one finishes) into a temp ZIP: no request timeout, page shows progress.
 * ZIP: <STORE>/<requestId>.jpg; several days picked → <YYYY-MM-DD>/<STORE>/<requestId>.jpg (IST capture day).
 * Serial per folder, oldest first, shown on image. No store code → NO-STORE/. Marked invalid → INVALID tag on image.
 * Jobs live in memory: a server restart drops them (temp files cleaned on start).
 */
const router = Router();

// ── Jobs ──────────────────────────────────────────────────────────────────
const KEEP_MS = 60 * 60_000; // finished ZIP kept 1 h
const TMP_DIR = path.join(os.tmpdir(), 'qcr-plots');
fs.rmSync(TMP_DIR, { recursive: true, force: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

/** id → { id, key, userId, status: running|done|failed|cancelled, total, done, failed, name, file, error, startedAt, finishedAt } */
const jobs = new Map();

const view = (j) =>
  j && {
    id: j.id,
    status: j.status,
    total: j.total,
    done: j.done,
    failed: j.failed.length,
    name: j.name,
    error: j.error ?? null,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt ?? null,
    // Plain link (no login header needed) → browser saves the file itself, no memory blow-up.
    download: j.status === 'done' ? `/plots/jobs/${j.id}/file?key=${j.key}` : null,
  };

function dropJob(j) {
  j.cancel = true;
  jobs.delete(j.id);
  if (j.file) fs.rm(j.file, { force: true }, () => {});
}

// Old jobs out every 5 min.
setInterval(() => {
  const now = Date.now();
  for (const j of jobs.values()) if (j.status !== 'running' && now - (j.finishedAt ?? j.startedAt) > KEEP_MS) dropJob(j);
}, 5 * 60_000).unref();

// File route first: checked by job secret, not login header.
router.get('/jobs/:id/file', (req, res, next) => {
  const j = jobs.get(req.params.id);
  const ok = j && typeof req.query.key === 'string' && req.query.key.length === j.key.length &&
    crypto.timingSafeEqual(Buffer.from(req.query.key), Buffer.from(j.key));
  if (!ok) return next(new HttpError(404, 'Download expired — make the images again'));
  if (j.status !== 'done') return next(new HttpError(409, 'Images not ready yet'));
  res.download(j.file, `${j.name}.zip`, (e) => e && !res.headersSent && next(e));
});

router.use(requireAuth, async (req, _res, next) => {
  try {
    req.access ??= await accessOf(req.user);
    if (!req.access.superAdmin) throw new HttpError(403, 'Only NHQ users can download plotted images');
    next();
  } catch (e) {
    next(e);
  }
});

const MAX_CAPTURES = 5000;
const PARALLEL = 12;
const FETCH_TIMEOUT_MS = 30_000;
export const NO_STORE = 'NO-STORE';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD');
const flag = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((v) => v === true || v === 'true' || v === '1');
const schema = z
  .object({
    from: day,
    to: day,
    client: z.string().trim().max(100).optional(),
    grnUpdated: flag,
    grnEdited: flag,
    columns: z
      .string()
      .optional()
      .transform((v) => {
        const picked = (v ?? 'captured,grn').split(',').map((s) => s.trim());
        return COLUMN_KEYS.filter((k) => picked.includes(k)); // fixed order
      }),
  })
  .transform((v) => (v.from <= v.to ? v : { ...v, from: v.to, to: v.from }));

async function load(req) {
  const f = parse(schema, req.query);
  const rows = await repo.documents.plotRows({ ...f, client: f.client || undefined }, req.user);
  return { f, rows };
}

function storeCounts(rows) {
  const m = new Map();
  for (const r of rows) {
    const k = r.storeCode || NO_STORE;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

router.get('/count', async (req, res) => {
  const { rows } = await load(req);
  const m = storeCounts(rows);
  const noStore = m.get(NO_STORE) ?? 0;
  m.delete(NO_STORE);
  res.json({
    captures: rows.length,
    stores: [...m].sort(([a], [b]) => a.localeCompare(b)).map(([code, count]) => ({ code, count })),
    noStore,
    max: MAX_CAPTURES,
  });
});

const safe = (s) => String(s || '').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

async function fetchPhoto(ref) {
  if (!ref) return null;
  if (ref.startsWith('data:')) {
    const i = ref.indexOf(',');
    return i > 0 ? Buffer.from(ref.slice(i + 1), ref.slice(0, i).includes('base64') ? 'base64' : 'utf8') : null;
  }
  const url = signBlobUrl(ref);
  if (!url || !/^https?:/i.test(url)) return null;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

/** Photo of a capture; none saved (newer scans: video only) → middle frame of its video. */
async function photoOf(r) {
  const photo = await fetchPhoto(r.photo);
  if (photo || !r.stream) return photo;
  const frames = await signedFrames(r.stream).catch(() => []);
  return fetchPhoto(frames[Math.floor(frames.length / 2)]);
}

/** Make every image into a temp ZIP, 200 per batch; progress on the job. */
async function runJob(j, rows, { columns, from, to }) {
  const out = fs.createWriteStream(j.file);
  const zip = archiver('zip', { zlib: { level: 1 } });
  const closed = new Promise((ok, bad) => {
    out.on('close', ok);
    out.on('error', bad);
    zip.on('error', bad);
  });
  zip.pipe(out);

  // Several days → one folder per day, stores inside.
  // Serial per folder, oldest first (rows come sorted by capture time).
  // File name = request id (capture id if none). Same name twice in a store → _2, _3.
  const next4 = new Map();
  const used = new Map();
  const byDate = from !== to;
  const tasks = rows.map((r) => {
    const store = r.storeCode || NO_STORE;
    const dir = `${byDate ? `${r.capturedAt ? istDay(new Date(r.capturedAt)) : 'NO-DATE'}/` : ''}${safe(store)}`;
    const n = (next4.get(dir) ?? 0) + 1;
    next4.set(dir, n);
    const serial = String(n).padStart(4, '0');
    const base = `${dir}/${safe(r.requestId) || `NO-REQUEST-ID_${safe(r.id)}`}`;
    const k = (used.get(base) ?? 0) + 1;
    used.set(base, k);
    return { r, store, serial, file: `${base}${k > 1 ? `_${k}` : ''}.jpg` };
  });

  // PARALLEL workers pull the next image as soon as theirs is done → one slow photo never holds up the rest.
  // Results go into the ZIP in finish order (names fixed up front, so order doesn't matter).
  let next = 0;
  const worker = async () => {
    while (!j.cancel && next < tasks.length) {
      const t = tasks[next++];
      try {
        const photo = await photoOf(t.r);
        const img = await renderPlot(t.r, { columns, serial: t.serial, storeCode: t.store, photo });
        if (!j.cancel) zip.append(img, { name: t.file, store: true }); // JPG already compressed
      } catch (e) {
        j.failed.push(`${t.file}	${e?.message ?? 'failed'}`);
      }
      j.done += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, tasks.length) }, worker));
  if (j.cancel) {
    zip.abort();
    out.destroy();
    fs.rm(j.file, { force: true }, () => {});
    return;
  }
  if (j.failed.length) zip.append(`Images that could not be made:\n${j.failed.join('\n')}\n`, { name: 'failed.txt' });
  await zip.finalize();
  await closed;
}

router.post('/jobs', async (req, res, next) => {
  // One running job per user.
  for (const j of jobs.values()) {
    if (j.userId === String(req.user.id) && j.status === 'running') {
      return next(new HttpError(409, 'Images are already being made — wait for them or cancel first'));
    }
  }
  const { f, rows } = await load(req);
  if (!f.columns.length) return next(new HttpError(400, 'Pick at least one column'));
  if (!rows.length) return next(new HttpError(404, 'No captures for this filter'));
  if (rows.length > MAX_CAPTURES) {
    return next(new HttpError(413, `${rows.length} captures — max ${MAX_CAPTURES} per download. Pick fewer days.`));
  }
  // Older finished jobs of this user → gone (one ZIP on disk per user).
  for (const j of jobs.values()) if (j.userId === String(req.user.id)) dropJob(j);

  const id = crypto.randomUUID();
  const j = {
    id,
    key: crypto.randomBytes(24).toString('hex'),
    userId: String(req.user.id),
    status: 'running',
    total: rows.length,
    done: 0,
    failed: [],
    name: ['plotted', f.from, f.to !== f.from ? f.to : '', safe(f.client)].filter(Boolean).join('_'),
    file: path.join(TMP_DIR, `${id}.zip`),
    startedAt: Date.now(),
  };
  jobs.set(id, j);
  runJob(j, rows, f)
    .then(() => {
      if (j.cancel) return;
      j.status = 'done';
      j.finishedAt = Date.now();
    })
    .catch((e) => {
      console.error('[plots] job', id, e);
      j.status = 'failed';
      j.error = 'Could not make the ZIP — try again';
      j.finishedAt = Date.now();
      fs.rm(j.file, { force: true }, () => {});
    });
  res.status(202).json(view(j));
});

const mine = (req) => {
  const j = jobs.get(req.params.id);
  if (!j || j.userId !== String(req.user.id)) throw new HttpError(404, 'Job not found');
  return j;
};

router.get('/jobs/current', (req, res) => {
  const list = [...jobs.values()].filter((j) => j.userId === String(req.user.id) && j.status !== 'cancelled');
  list.sort((a, b) => b.startedAt - a.startedAt);
  res.json(view(list[0]) ?? null);
});

router.get('/jobs/:id', (req, res) => {
  res.json(view(mine(req)));
});

router.delete('/jobs/:id', (req, res) => {
  const j = mine(req);
  j.status = 'cancelled';
  dropJob(j);
  res.status(204).end();
});

export default router;

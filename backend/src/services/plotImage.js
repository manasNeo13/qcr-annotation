/**
 * Plotted image: capture photo (left) + field table (right) → JPG buffer (~4x faster + ~5x smaller than PNG).
 * Columns picked by the user: captured (Neophyte read), grn (GRN submitted), sdk (edited in SDK), dash (edited by Neophyte).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GlobalFonts, createCanvas, loadImage } from '@napi-rs/canvas';

const FONT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'fonts');
GlobalFonts.registerFromPath(path.join(FONT_DIR, 'Baloo2-500.ttf'), 'Baloo2');
GlobalFonts.registerFromPath(path.join(FONT_DIR, 'Baloo2-700.ttf'), 'Baloo2Bold');

const W = 1600;
const H = 900;
const PAD = 32;
const BAR_H = 68;

const C = {
  bg: '#f0f2f8',
  paper: '#ffffff',
  ink: '#242c3a',
  muted: '#425466',
  subtle: '#94a3b8',
  border: '#e2e8f0',
  surface: '#f8fafc',
  brand: '#00ac69',
  brandDark: '#007849',
  brandSoft: '#ecfdf5',
  red: '#b91c1c',
  redSoft: '#fef2f2',
  amber: '#c2410c',
  amberSoft: '#fff7ed',
};

export const COLUMNS = {
  captured: { title: 'Neophyte Captured', head: C.brand },
  grn: { title: 'GRN Submitted', head: '#1d4ed8' },
  sdk: { title: 'Edited in Neophyte SDK', head: C.amber },
  dash: { title: 'Edited by Neophyte', head: '#7c3aed' },
};
export const COLUMN_KEYS = Object.keys(COLUMNS);

const FIELDS = [
  { key: 'mrp', label: 'MRP' },
  { key: 'mfgDate', label: 'MFG Date' },
  { key: 'expiryDate', label: 'EXP Date' },
  { key: 'batchNumber', label: 'Batch No' },
];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const blank = (v) => v == null || v === '';
const normBatch = (v) => String(v).replace(/\s+/g, '').toUpperCase();

/** Same field value? (MRP by number, batch ignoring spaces / case, dates as-is.) */
export function sameVal(key, a, b) {
  if (blank(a) || blank(b)) return blank(a) && blank(b);
  if (key === 'mrp') return Math.abs(Number(a) - Number(b)) < 0.01;
  if (key === 'batchNumber') return normBatch(a) === normBatch(b);
  return a === b;
}

function show(key, v) {
  if (blank(v)) return null;
  if (key === 'mfgDate' || key === 'expiryDate') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    return m ? `${m[3]} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : String(v);
  }
  if (key === 'mrp') return String(Number(v));
  return String(v);
}

function roundRect(ctx, x, y, w, h, r, fill) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
}

/** Text shrunk to fit width (down to 60%), then cut with "…". */
function fitText(ctx, text, x, y, maxW, size, font, color, align = 'center') {
  let s = size;
  ctx.font = `${s}px ${font}`;
  while (ctx.measureText(text).width > maxW && s > size * 0.6) {
    s -= 1;
    ctx.font = `${s}px ${font}`;
  }
  let t = text;
  if (ctx.measureText(t).width > maxW) {
    while (t.length > 1 && ctx.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
    t = `${t}…`;
  }
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillText(t, x, y);
}

/** Header text on up to 2 lines. */
function headText(ctx, text, cx, cy, maxW) {
  ctx.font = '22px Baloo2Bold';
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (ctx.measureText(text).width <= maxW) return ctx.fillText(text, cx, cy);
  const words = text.split(' ');
  let best = 1;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    if (Math.max(ctx.measureText(a).width, ctx.measureText(b).width) <= maxW) best = i;
  }
  ctx.fillText(words.slice(0, best).join(' '), cx, cy - 13);
  ctx.fillText(words.slice(best).join(' '), cx, cy + 13);
}

async function drawPhoto(ctx, buf, x, y, w, h) {
  roundRect(ctx, x, y, w, h, 12, C.paper);
  let img = null;
  if (buf) {
    try {
      img = await loadImage(buf);
    } catch {
      img = null;
    }
  }
  if (!img) {
    fitText(ctx, 'Photo not available', x + w / 2, y + h / 2, w - 40, 24, 'Baloo2', C.subtle);
    return;
  }
  const inner = 8;
  const s = Math.min((w - inner * 2) / img.width, (h - inner * 2) / img.height);
  const dw = img.width * s;
  const dh = img.height * s;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x + inner, y + inner, w - inner * 2, h - inner * 2, 8);
  ctx.clip();
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  ctx.restore();
}

/** session_results.invalid_reason → words on the image. */
const INVALID_TEXT = { bad_photo: 'Bad photo', blurred: 'Blurred', low_light: 'Low light', no_media: 'No image/video present' };

/**
 * @param {object} row   from repo.documents.plotRows
 * @param {object} opts  { columns: string[], serial: string, storeCode: string, photo: Buffer|null }
 * @returns {Promise<Buffer>} JPG
 */
export async function renderPlot(row, { columns, serial, storeCode, photo }) {
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);

  // Top bar: request id + store · serial.
  ctx.fillStyle = C.paper;
  ctx.fillRect(0, 0, W, BAR_H);
  ctx.fillStyle = C.brand;
  ctx.fillRect(0, BAR_H - 4, W, 4);
  ctx.font = '20px Baloo2';
  ctx.fillStyle = C.subtle;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  // No request id (old capture) → say so, show capture id instead.
  const label = row.requestId ? 'Request ID' : 'No Request ID · Capture ID';
  ctx.fillText(label, PAD, BAR_H / 2);
  const labelW = ctx.measureText(label).width + 12;
  const tag = `${storeCode} · ${serial}`;
  ctx.font = '20px Baloo2Bold';
  const tagW = ctx.measureText(tag).width + 32;
  fitText(ctx, row.requestId || row.id, PAD + labelW, BAR_H / 2, W - PAD * 3 - labelW - tagW, 24, 'Baloo2Bold', C.ink, 'left');
  roundRect(ctx, W - PAD - tagW, BAR_H / 2 - 18, tagW, 36, 18, C.brandSoft);
  fitText(ctx, tag, W - PAD - tagW / 2, BAR_H / 2 + 1, tagW - 16, 20, 'Baloo2Bold', C.brandDark);

  // Photo, left.
  const top = BAR_H + PAD;
  const photoW = 600;
  await drawPhoto(ctx, photo, PAD, top, photoW, H - top - PAD);

  // Marked invalid by a person → red tag over the photo.
  if (row.invalid) {
    const why = INVALID_TEXT[row.invalidReason];
    const text = why ? `INVALID · ${why}` : 'INVALID';
    ctx.font = '28px Baloo2Bold';
    const w = ctx.measureText(text).width + 44;
    roundRect(ctx, PAD + 20, top + 20, w, 52, 10, C.red);
    fitText(ctx, text, PAD + 20 + w / 2, top + 47, w - 20, 28, 'Baloo2Bold', '#ffffff');
  }

  // Table, right.
  const tx = PAD + photoW + PAD;
  const tw = W - tx - PAD;
  const gap = 8;
  const fieldW = 170;
  const colW = (tw - fieldW - gap * columns.length) / columns.length;
  const headH = 76;
  const legendH = 44;
  const rowH = (H - top - PAD - headH - legendH - gap * (FIELDS.length + 1) - 12) / FIELDS.length;
  const colX = (i) => tx + fieldW + gap + i * (colW + gap);

  roundRect(ctx, tx, top, fieldW, headH, 10, C.ink);
  headText(ctx, 'Field', tx + fieldW / 2, top + headH / 2, fieldW - 16);
  columns.forEach((k, i) => {
    roundRect(ctx, colX(i), top, colW, headH, 10, COLUMNS[k].head);
    headText(ctx, COLUMNS[k].title, colX(i) + colW / 2, top + headH / 2, colW - 20);
  });

  const both = columns.includes('captured') && columns.includes('grn');
  FIELDS.forEach(({ key, label }, r) => {
    const y = top + headH + gap + r * (rowH + gap);
    const cy = y + rowH / 2;
    roundRect(ctx, tx, y, fieldW, rowH, 10, C.surface);
    fitText(ctx, label, tx + 20, cy, fieldW - 28, 24, 'Baloo2Bold', C.ink, 'left');

    const cap = row.captured?.[key];
    const grn = row.grn?.[key];
    const match = both && !blank(cap) && !blank(grn) ? sameVal(key, cap, grn) : null;

    columns.forEach((k, i) => {
      let v = null;
      let bg = C.paper;
      let fg = C.ink;
      let font = 'Baloo2';
      if (k === 'captured' || k === 'grn') {
        v = show(key, k === 'captured' ? cap : grn);
        if (match === true) [bg, fg] = [C.brandSoft, C.brandDark];
        if (match === false) [bg, fg, font] = [C.redSoft, C.red, 'Baloo2Bold'];
      } else {
        const src = k === 'sdk' ? row.sdk : row.dash;
        const before = k === 'sdk' ? row.captured : row.beforeDash;
        if (src && !sameVal(key, src[key], before?.[key])) {
          v = show(key, src[key]) ?? 'Removed';
          [bg, fg, font] = [C.amberSoft, C.amber, 'Baloo2Bold'];
        }
      }
      roundRect(ctx, colX(i), y, colW, rowH, 10, bg);
      fitText(ctx, v ?? 'NULL', colX(i) + colW / 2, cy, colW - 24, 26, font, v == null ? C.subtle : fg);
    });
  });

  // Legend.
  const ly = H - PAD - legendH / 2;
  const items = [];
  if (both) items.push(['Captured = GRN', C.brandSoft, C.brand], ['Captured ≠ GRN', C.redSoft, C.red]);
  if (columns.includes('sdk') || columns.includes('dash')) items.push(['Edited value', C.amberSoft, C.amber]);
  items.push(['NULL = no value / no edit', C.paper, '#cbd5e1']);
  let lx = tx;
  ctx.font = '18px Baloo2';
  for (const [text, fill, stroke] of items) {
    roundRect(ctx, lx, ly - 9, 18, 18, 4, fill);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = C.muted;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, lx + 26, ly + 1);
    lx += 26 + ctx.measureText(text).width + 28;
  }

  return canvas.encode('jpeg', 90);
}

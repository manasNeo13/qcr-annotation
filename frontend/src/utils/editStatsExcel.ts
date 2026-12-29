/**
 * Edit Stats → Excel file, one sheet per topic: Count · By annotator · Edited images · All images.
 * exceljs is loaded only when someone downloads (big library, not part of the normal page load).
 */
import type { Workbook, Worksheet } from 'exceljs';
import { LATENCY_KEYS } from '../types';
import type { AnnotatorStats, DocMetadata, EditField, EditStats, StatsRow } from '../types';
import { accuracy, type Cell, EDIT_FIELDS, FIELD_LABELS, pct, SDK_EDITOR, toIST } from './editStats';

export type SheetKey = 'count' | 'annotators' | 'edited' | 'all';

export const SHEETS: { key: SheetKey; label: string; hint: string }[] = [
  { key: 'count', label: 'Count', hint: 'Total, invalid, edited and not edited, per field and per day' },
  { key: 'annotators', label: 'By annotator', hint: 'How many images each person changed' },
  { key: 'edited', label: 'Edited images only', hint: 'Only images where SDK or a person changed a value' },
  { key: 'all', label: 'All images', hint: 'Every image, edited or not (invalid data left out)' },
];

/** Someone (SDK or a person) changed a value, even if it ended up back at the model's value. */
export const isEdited = (r: StatsRow) => r.editors.length > 0;

interface Input {
  stats: EditStats;
  sheets: Record<SheetKey, boolean>;
  range: string;
  client: string;
  /** Image sheets show Env ID instead of Request ID (Reliance). */
  useEnvId: boolean;
  /** Only this person ('' = everyone): By annotator + image sheets. */
  annotator: string;
}

const HEAD_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } } as const;
const CHANGED_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2B3' } } as const;

function headRow(ws: Worksheet, cells: Cell[]) {
  const row = ws.addRow(cells);
  row.font = { bold: true };
  row.eachCell((c) => {
    c.fill = HEAD_FILL;
    c.alignment = { wrapText: true, vertical: 'middle' };
  });
  return row;
}

function title(ws: Worksheet, text: string) {
  ws.addRow([]);
  ws.addRow([text]).font = { bold: true, size: 13 };
}

const widths = (ws: Worksheet, list: number[]) => list.forEach((w, i) => (ws.getColumn(i + 1).width = w));

function countSheet(wb: Workbook, { stats: s, range, client }: Input) {
  const ws = wb.addWorksheet('Count');
  widths(ws, [40, 14, 14, 14, 14, 14, 14, 14]);
  ws.addRow(['Edit Stats']).font = { bold: true, size: 16 };
  ws.addRow(['Dates', range]);
  ws.addRow(['Client', client]);
  ws.addRow(['Downloaded at', toIST(new Date().toISOString())]);

  const invalid = s.invalid ?? 0;
  title(ws, '1. Captures');
  headRow(ws, ['', 'Count', 'What it means']);
  ws.addRow(['All captures', s.total + invalid, 'Every capture, invalid data included']);
  ws.addRow(['Invalid data', invalid, 'Marked invalid by the team, left out of everything below']);
  ws.addRow(['Counted captures', s.total, 'All captures minus invalid data']).font = { bold: true };

  if (s.rows) {
    const by = { sdkChecked: 0, sdkLeft: 0, team: 0, both: 0, back: 0 };
    for (const r of s.rows) {
      if (!isEdited(r)) continue;
      const sdk = r.editors.includes(SDK_EDITOR);
      const team = r.editors.some((e) => e !== SDK_EDITOR);
      by[sdk && team ? 'both' : !sdk ? 'team' : r.checked ? 'sdkChecked' : 'sdkLeft'] += 1;
      if (!r.changed.length) by.back += 1;
    }
    const edited = by.sdkChecked + by.sdkLeft + by.team + by.both;
    title(ws, '2. Edited or not (counted captures)');
    headRow(ws, ['', 'Count', 'What it means']);
    ws.addRow(['Not edited', s.rows.length - edited, 'Nobody changed the value the model read (includes images the team has not checked yet)']);
    ws.addRow(['Edited', edited, 'SDK or the team changed at least one value (= rows in "Edited images")']).font = { bold: true };
    ws.addRow(['   SDK edited, team checked, no change', by.sdkChecked, 'Changed in the store app, the team checked it and kept the value']);
    ws.addRow(['   SDK edited, not checked yet', by.sdkLeft, 'Changed in the store app, the team still has to check it']);
    ws.addRow(['   Only team', by.team, 'Normal images: store app changed nothing, the team fixed a value in this dashboard']);
    ws.addRow(['   SDK and team', by.both, 'Changed in the store app, then again in this dashboard']);
    ws.addRow(['   Back to model value', by.back, 'Part of "Edited": in the end the value is the same as the model read']);
  }

  title(ws, '3. Which field was edited (counted captures)');
  headRow(ws, ['Field', 'SDK edited', 'SDK edited %', 'Team edited', 'Team edited %', 'Final value differs from model', 'Differs %', 'Model accuracy']);
  const line = (k: EditField | 'any', label: string) => {
    const sdk = s.bySource.sdk[k];
    const team = s.bySource.dashboard[k];
    return ws.addRow([label, sdk, pct(sdk, s.total), team, pct(team, s.total), s.changed[k], pct(s.changed[k], s.total), accuracy(s.changed[k], s.total)]);
  };
  EDIT_FIELDS.forEach((k) => line(k, FIELD_LABELS[k]));
  line('any', 'Any field').font = { bold: true };
  for (const note of [
    `How to read: every % = count ÷ ${s.total} counted captures. Model accuracy = 100% − "Differs %".`,
    'SDK edited + Team edited is not the same as "differs": one image can be edited by both, or end up back at the model value.',
    'One image can have several fields edited, so the fields add up to more than "Any field".',
    'Images not checked yet count as correct, so accuracy can go down as the team checks more.',
  ]) ws.addRow([note]).font = { italic: true };

  title(ws, '4. By day (counted captures)');
  headRow(ws, ['Capture day', 'Counted', 'SDK edited', 'Team edited', 'Final value differs from model', 'Model accuracy']);
  for (const d of s.byDay) {
    ws.addRow([d.date, d.total, d.bySource.sdk.any, d.bySource.dashboard.any, d.changed.any, accuracy(d.changed.any, d.total)]);
  }
}

function annotatorSheet(wb: Workbook, people: AnnotatorStats[]) {
  const ws = wb.addWorksheet('By annotator', { views: [{ state: 'frozen', ySplit: 2 }] });
  widths(ws, [28, 16, ...EDIT_FIELDS.map(() => 16)]);
  ws.addRow(['Images each person changed. Images checked but not changed, and invalid data, are not in here.']).font = { italic: true };
  headRow(ws, ['Annotator', 'Images changed', ...EDIT_FIELDS.map((k) => `${FIELD_LABELS[k]} changed`)]);
  for (const a of [...people].sort((x, y) => Number(y.name === SDK_EDITOR) - Number(x.name === SDK_EDITOR))) {
    ws.addRow([a.name === SDK_EDITOR ? 'SDK (store app, not a person)' : a.name, a.changed.any, ...EDIT_FIELDS.map((k) => a.changed[k])]);
  }
}

const VALUE: Record<EditField, (m: DocMetadata) => Cell> = {
  batch: (m) => m.batchNumber,
  mrp: (m) => m.mrp,
  mfd: (m) => m.mfgDate,
  expiry: (m) => m.expiryDate,
};

function imageSheet(wb: Workbook, name: string, rows: StatsRow[], useEnvId: boolean) {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', xSplit: 1, ySplit: 1 }] });
  const lead = [useEnvId ? 'Env ID' : 'Request ID', 'Capture day', 'EAN', 'Assigned to', 'Edited?', 'Edited by', 'Fields changed'];
  headRow(ws, [
    ...lead,
    ...EDIT_FIELDS.flatMap((k) => [`${FIELD_LABELS[k]} (model)`, `${FIELD_LABELS[k]} (final)`]),
    'Last edited at (IST)', 'Started at (IST)', 'Finished at (IST)',
    ...LATENCY_KEYS.map((k) => (k === 'vlm' ? 'Model latency (ms)' : `Latency ${k} (ms)`)),
  ]);
  widths(ws, [30, 13, 17, 16, 10, 22, 24, ...EDIT_FIELDS.flatMap(() => [16, 16]), 25, 25, 25, ...LATENCY_KEYS.map(() => 13)]);
  for (const r of rows) {
    const row = ws.addRow([
      (useEnvId ? r.envId : r.requestId) || r.id, r.captureDay, r.ean, r.assignedTo ?? '', isEdited(r) ? 'Yes' : 'No', r.editors.join(', '),
      r.changed.length ? r.changed.map((k) => FIELD_LABELS[k]).join(', ') : isEdited(r) ? 'Back to model value' : '',
      ...EDIT_FIELDS.flatMap((k) => [VALUE[k](r.original), VALUE[k](r.final)]),
      toIST(r.lastEditedAt), toIST(r.startedAt), toIST(r.finishedAt),
      ...LATENCY_KEYS.map((k) => r.latencyMs?.[k] ?? ''),
    ]);
    // Changed final value → yellow.
    r.changed.forEach((k) => (row.getCell(lead.length + EDIT_FIELDS.indexOf(k) * 2 + 2).fill = CHANGED_FILL));
  }
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
}

export async function buildEditStatsExcel(input: Input): Promise<ArrayBuffer> {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  const { stats, sheets, annotator, useEnvId } = input;
  const rows = (stats.rows ?? []).filter((r) => !annotator || r.editors.includes(annotator));
  if (sheets.count) countSheet(wb, input);
  if (sheets.annotators) annotatorSheet(wb, stats.annotators.filter((a) => !annotator || a.name === annotator));
  if (sheets.edited) imageSheet(wb, 'Edited images', rows.filter(isEdited), useEnvId);
  if (sheets.all) imageSheet(wb, 'All images', rows, useEnvId);
  return (await wb.xlsx.writeBuffer()) as ArrayBuffer;
}

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  FormGroup,
  MenuItem,
  TextField,
  Typography,
} from '@mui/material';
import DownloadIcon from '@mui/icons-material/FileDownloadOutlined';
import dayjs from 'dayjs';
import { api } from '../api';
import type { AnnotatorStats, EditStats, FieldCounts, StatsFilter } from '../types';
import { colors } from '../theme';
import { clientLabel } from '../utils/clients';
import { rangeLabel } from '../utils/format';
import { downloadBlob } from '../utils/editStats';
import { buildEditStatsExcel, type SheetKey, SHEETS } from '../utils/editStatsExcel';

const ALL = '';

/** 'YYYY-MM-DD' list from..to (inclusive). */
function daysOf(from: string, to: string) {
  const out: string[] = [];
  for (let d = dayjs(from); !d.isAfter(dayjs(to), 'day'); d = d.add(1, 'day')) out.push(d.format('YYYY-MM-DD'));
  return out;
}

const addCounts = (a: FieldCounts, b: FieldCounts) => {
  for (const k of Object.keys(a) as (keyof FieldCounts)[]) a[k] += b[k];
};

/** Day answers → one. Every number is a plain sum, so all sheets come from the same rows and always add up. */
function mergeDays(parts: EditStats[]): EditStats {
  const zero = (): FieldCounts => ({ batch: 0, mrp: 0, mfd: 0, expiry: 0, any: 0 });
  const out = { total: 0, invalid: 0, changed: zero(), bySource: { dashboard: zero(), sdk: zero() } };
  const people = new Map<string, AnnotatorStats>();
  for (const p of parts) {
    out.total += p.total;
    out.invalid += p.invalid ?? 0;
    addCounts(out.changed, p.changed);
    addCounts(out.bySource.dashboard, p.bySource.dashboard);
    addCounts(out.bySource.sdk, p.bySource.sdk);
    for (const a of p.annotators) {
      const cur = people.get(a.name) ?? { name: a.name, images: 0, saves: 0, changed: zero() };
      cur.images += a.images;
      cur.saves += a.saves;
      addCounts(cur.changed, a.changed);
      people.set(a.name, cur);
    }
  }
  return {
    ...out,
    byDay: parts.flatMap((p) => p.byDay),
    annotators: [...people.values()].sort((a, b) => b.images - a.images || a.name.localeCompare(b.name)),
    rows: parts.flatMap((p) => p.rows ?? []),
  };
}

/**
 * Stats + image rows, asked one capture day at a time (small, fast answers; a month of prod data in one go
 * was huge and slow). "All dates" → one call.
 */
async function loadDetail(filter: StatsFilter, onDay: (done: number, total: number) => void): Promise<EditStats> {
  if (!filter.from) return api.getStats(filter, true);
  const days = daysOf(filter.from, filter.to ?? filter.from);
  const parts: EditStats[] = new Array(days.length);
  let done = 0;
  let next = 0;
  const worker = async () => {
    while (next < days.length) {
      const i = next++;
      parts[i] = await api.getStats({ ...filter, from: days[i], to: days[i] }, true);
      onDay(++done, days.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, days.length) }, worker));
  return mergeDays(parts);
}

interface Props {
  open: boolean;
  onClose: () => void;
  filter: StatsFilter;
  /** Already-loaded stats (annotator list for the select). */
  stats?: EditStats;
}

/** Pick sheets → one Excel file. */
export default function ExportStatsDialog({ open, onClose, filter, stats }: Props) {
  const qc = useQueryClient();
  const [picked, setPicked] = useState<Record<SheetKey, boolean>>({
    count: true,
    annotators: true,
    edited: true,
    all: false,
  });
  const [annotator, setAnnotator] = useState(ALL);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const anyPicked = Object.values(picked).some(Boolean);
  const toggle = (k: SheetKey) => setPicked((p) => ({ ...p, [k]: !p[k] }));

  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      // "All dates" is one very big answer → image rows only when an image sheet is ticked.
      const needRows = picked.edited || picked.all || (picked.count && !!filter.from);
      const s = needRows
        ? await qc.fetchQuery({
            queryKey: ['edit-stats', filter, 'detail'],
            queryFn: () => loadDetail(filter, (done, total) => setProgress(`Day ${done} of ${total}…`)),
            staleTime: 0,
            gcTime: 0,
          })
        : await api.getStats(filter);
      setProgress('Making the file…');
      const file = await buildEditStatsExcel({
        stats: s,
        sheets: picked,
        range: rangeLabel(filter.from, filter.to),
        client: filter.client ? clientLabel(filter.client) : 'All clients',
        useEnvId: /^reliance/i.test(filter.client ?? ''),
        annotator,
      });
      const tag = [filter.from ?? 'all', filter.to && filter.to !== filter.from ? filter.to : '', filter.client, annotator]
        .filter(Boolean)
        .join('_')
        .replace(/[^\w.-]+/g, '-');
      downloadBlob(`edit-stats_${tag}.xlsx`, new Blob([file], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      onClose();
    } catch (e) {
      setErr((e as Error).message || 'Export failed');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} fullWidth maxWidth="xs">
      <DialogTitle sx={{ fontWeight: 700, pb: 0.5 }}>Download Excel</DialogTitle>
      <DialogContent>
        <Typography sx={{ color: colors.muted, mb: 2 }}>
          {rangeLabel(filter.from, filter.to)} · {filter.client ? clientLabel(filter.client) : 'All clients'}
        </Typography>

        <Typography variant="h6" sx={{ mb: 0.5 }}>
          Pick sheets
        </Typography>
        <FormGroup sx={{ mb: 2 }}>
          {SHEETS.map((r) => (
            <FormControlLabel
              key={r.key}
              control={<Checkbox size="small" checked={picked[r.key]} onChange={() => toggle(r.key)} />}
              label={
                <Box sx={{ lineHeight: 1.3, py: 0.5 }}>
                  <Typography sx={{ fontWeight: 600, lineHeight: 1.3 }}>{r.label}</Typography>
                  <Typography sx={{ fontSize: 12.5, color: colors.muted, lineHeight: 1.3 }}>{r.hint}</Typography>
                </Box>
              }
            />
          ))}
        </FormGroup>

        <TextField
          select
          fullWidth
          size="small"
          label="Annotator"
          value={annotator}
          onChange={(e) => setAnnotator(e.target.value)}
          disabled={!picked.annotators && !picked.edited && !picked.all}
          helperText="Narrows every sheet except Count"
          slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
        >
          <MenuItem value={ALL}>All annotators</MenuItem>
          {(stats?.annotators ?? []).map((a) => (
            <MenuItem key={a.name} value={a.name}>
              {a.name}
            </MenuItem>
          ))}
        </TextField>

        {err && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {err}
          </Alert>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2.5 }}>
        <Button color="secondary" variant="outlined" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" startIcon={<DownloadIcon />} onClick={run} disabled={!anyPicked || busy}>
          {busy ? (progress ?? 'Preparing…') : 'Download'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

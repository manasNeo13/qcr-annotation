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
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import DownloadIcon from '@mui/icons-material/FileDownloadOutlined';
import dayjs from 'dayjs';
import { api } from '../api';
import type { EditStats, StatsFilter } from '../types';
import { colors } from '../theme';
import { clientLabel } from '../utils/clients';
import { rangeLabel } from '../utils/format';
import { annotatorLines, type Cell, dayLines, detailLines, downloadCsv, summaryLines, toCsv } from '../utils/editStats';

type Report = 'summary' | 'days' | 'annotators' | 'detail';

const REPORTS: { key: Report; label: string; hint: string }[] = [
  { key: 'summary', label: 'Summary', hint: 'Accuracy per field: overall, Dashboard, SDK' },
  { key: 'days', label: 'By capture day', hint: 'Same numbers, one row per day' },
  { key: 'annotators', label: 'By annotator', hint: 'Images handled and fields changed per person' },
  { key: 'detail', label: 'Image-level detail', hint: 'Every image: original vs final values' },
];

const ALL = '';

/** 'YYYY-MM-DD' list from..to (inclusive). */
function daysOf(from: string, to: string) {
  const out: string[] = [];
  for (let d = dayjs(from); !d.isAfter(dayjs(to), 'day'); d = d.add(1, 'day')) out.push(d.format('YYYY-MM-DD'));
  return out;
}

/**
 * Image-level rows asked one capture day at a time (small, fast answers; a month of prod data in one go
 * was huge and slow). Totals come from the normal (saved-daily) stats. "All dates" → one call as before.
 */
async function loadDetail(filter: StatsFilter, onDay: (done: number, total: number) => void): Promise<EditStats> {
  if (!filter.from) return api.getStats(filter, true);
  const days = daysOf(filter.from, filter.to ?? filter.from);
  const parts: EditStats['rows'][] = new Array(days.length);
  let done = 0;
  let next = 0;
  const worker = async () => {
    while (next < days.length) {
      const i = next++;
      const d = await api.getStats({ ...filter, from: days[i], to: days[i] }, true);
      parts[i] = d.rows ?? [];
      onDay(++done, days.length);
    }
  };
  const [totals] = await Promise.all([api.getStats(filter), ...Array.from({ length: Math.min(2, days.length) }, worker)]);
  return { ...totals, rows: parts.flatMap((r) => r ?? []) };
}

interface Props {
  open: boolean;
  onClose: () => void;
  filter: StatsFilter;
  /** Already-loaded stats (annotator list for the select). */
  stats?: EditStats;
}

/** Pick reports → one CSV, sections separated by a blank line + title row. */
export default function ExportStatsDialog({ open, onClose, filter, stats }: Props) {
  const qc = useQueryClient();
  const [picked, setPicked] = useState<Record<Report, boolean>>({
    summary: true,
    days: false,
    annotators: true,
    detail: false,
  });
  const [annotator, setAnnotator] = useState(ALL);
  const [changedOnly, setChangedOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const anyPicked = Object.values(picked).some(Boolean);
  const toggle = (k: Report) => setPicked((p) => ({ ...p, [k]: !p[k] }));

  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      const s = picked.detail
        ? await qc.fetchQuery({
            queryKey: ['edit-stats', filter, 'detail'],
            queryFn: () => loadDetail(filter, (done, total) => setProgress(`Day ${done} of ${total}…`)),
          })
        : stats ?? (await api.getStats(filter));

      const people = annotator ? s.annotators.filter((a) => a.name === annotator) : s.annotators;
      const rows = (s.rows ?? [])
        .filter((r) => !annotator || r.editors.includes(annotator))
        .filter((r) => !changedOnly || r.changed.length > 0);

      const range = rangeLabel(filter.from, filter.to);
      const head: Cell[][] = [
        ['Edit stats', range],
        ['Client', filter.client ? clientLabel(filter.client) : 'All clients'],
        ...(annotator ? [['Annotator', annotator]] : []),
        [],
      ];
      const sections: Cell[][][] = [];
      if (picked.summary) sections.push([['Summary'], ...summaryLines(s)]);
      if (picked.days) sections.push([['By capture day'], ...dayLines(s)]);
      if (picked.annotators) sections.push([['By annotator'], ...annotatorLines(people)]);
      if (picked.detail) sections.push([['Image-level detail'], ...detailLines(rows, /^reliance/i.test(filter.client ?? ''))]);

      const lines = [...head, ...sections.flatMap((sec, i) => (i ? [[], ...sec] : sec))];
      const tag = [filter.from ?? 'all', filter.to && filter.to !== filter.from ? filter.to : '', filter.client, annotator]
        .filter(Boolean)
        .join('_')
        .replace(/[^\w.-]+/g, '-');
      downloadCsv(`edit-stats_${tag}.csv`, toCsv(lines));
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
      <DialogTitle sx={{ fontWeight: 700, pb: 0.5 }}>Export CSV</DialogTitle>
      <DialogContent>
        <Typography sx={{ color: colors.muted, mb: 2 }}>
          {rangeLabel(filter.from, filter.to)} · {filter.client ? clientLabel(filter.client) : 'All clients'}
        </Typography>

        <Typography variant="h6" sx={{ mb: 0.5 }}>
          Include
        </Typography>
        <FormGroup sx={{ mb: 2 }}>
          {REPORTS.map((r) => (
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
          disabled={!picked.annotators && !picked.detail}
          helperText="Narrows the annotator and detail sections"
          slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
        >
          <MenuItem value={ALL}>All annotators</MenuItem>
          {(stats?.annotators ?? []).map((a) => (
            <MenuItem key={a.name} value={a.name}>
              {a.name}
            </MenuItem>
          ))}
        </TextField>

        <FormControlLabel
          sx={{ mt: 1 }}
          disabled={!picked.detail}
          control={<Switch size="small" checked={changedOnly} onChange={(e) => setChangedOnly(e.target.checked)} />}
          label="Detail: only images with a change"
        />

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

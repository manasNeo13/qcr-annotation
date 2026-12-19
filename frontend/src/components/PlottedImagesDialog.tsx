import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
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
  LinearProgress,
  MenuItem,
  TextField,
  Typography,
} from '@mui/material';
import DownloadIcon from '@mui/icons-material/FileDownloadOutlined';
import { api } from '../api';
import { API_URL, request, USE_MOCK } from '../api/client';
import { readDateMemory } from '../hooks/dateMemory';
import { colors } from '../theme';
import { NO_CLIENT, clientLabel } from '../utils/clients';

type Col = 'captured' | 'grn' | 'sdk' | 'dash';

const COLS: { key: Col; label: string }[] = [
  { key: 'captured', label: 'Neophyte captured' },
  { key: 'grn', label: 'GRN submitted' },
  { key: 'sdk', label: 'Edited in Neophyte SDK' },
  { key: 'dash', label: 'Edited by Neophyte' },
];

interface Count {
  captures: number;
  stores: { code: string; count: number }[];
  noStore: number;
  max: number;
}

interface Job {
  id: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  total: number;
  done: number;
  failed: number;
  name: string;
  error: string | null;
  download: string | null;
}

const POLL_MS = 5000;
/** Plain link → browser saves the ZIP itself (no big file held in page memory). */
const save = (job: Job) => {
  if (!job.download) return;
  const a = document.createElement('a');
  a.href = `${API_URL}${job.download}`;
  a.download = `${job.name}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
};

const ALL = '';
const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

/** NHQ: dates + client + filters + columns → ZIP of plotted images, one folder per store (several days → per date, then store). */
export default function PlottedImagesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [from, setFrom] = useState(today());
  const [to, setTo] = useState(today());
  const [client, setClient] = useState(ALL);
  const [grnUpdated, setGrnUpdated] = useState(false);
  const [grnEdited, setGrnEdited] = useState(false);
  const [cols, setCols] = useState<Record<Col, boolean>>({ captured: true, grn: true, sdk: false, dash: false });
  const [count, setCount] = useState<Count | null>(null);
  const [counting, setCounting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const saved = useRef<string | null>(null); // job id already downloaded (auto save once)
  const running = job?.status === 'running';
  const busy = starting || running;

  const { data: options } = useQuery({ queryKey: ['filter-options'], queryFn: api.getFilterOptions, staleTime: 5 * 60_000, enabled: open });

  // Reopened → pick up a job still running (or just finished) on the server.
  useEffect(() => {
    if (!open || USE_MOCK) return;
    let live = true;
    request<Job | null>('/plots/jobs/current')
      .then((j) => {
        if (!live || !j) return;
        if (j.status === 'done') saved.current = j.id; // already offered before — show button, don't auto save
        setJob(j);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [open]);

  // Poll progress while running (also when dialog closed → finished ZIP still saves).
  useEffect(() => {
    if (!job || job.status !== 'running') return;
    let live = true;
    const t = setTimeout(() => {
      request<Job>(`/plots/jobs/${job.id}`)
        .then((j) => live && setJob(j))
        .catch((e) => live && (setErr((e as Error).message), setJob(null)));
    }, POLL_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [job]);

  // Finished → save once.
  useEffect(() => {
    if (job?.status === 'done' && saved.current !== job.id) {
      saved.current = job.id;
      save(job);
    }
  }, [job]);

  // Start from the range + client picked on the list pages.
  useEffect(() => {
    if (!open || running) return;
    const m = readDateMemory();
    const f = m?.from ?? today();
    setFrom(f);
    setTo(m?.to ?? f);
    setClient(m?.client && m.client !== NO_CLIENT ? m.client : ALL);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on open; keep picks while a job runs
  }, [open]);

  const picked = COLS.filter((c) => cols[c.key]).map((c) => c.key);
  const qs = (withCols = false) => {
    const q = new URLSearchParams({ from, to });
    if (client) q.set('client', client);
    if (grnUpdated) q.set('grnUpdated', '1');
    if (grnEdited) q.set('grnEdited', '1');
    if (withCols) q.set('columns', picked.join(','));
    return q;
  };

  // Picks changed after a finished / stopped ZIP → old result no longer matches: hide it, offer Make ZIP again.
  const pickKey = [from, to, client, grnUpdated, grnEdited, ...COLS.map((c) => cols[c.key])].join('|');
  const lastPick = useRef(pickKey);
  useEffect(() => {
    if (lastPick.current === pickKey) return;
    lastPick.current = pickKey;
    setJob((j) => (j && j.status !== 'running' ? null : j));
  }, [pickKey]);

  // Live count for the picked filter.
  useEffect(() => {
    if (!open || USE_MOCK || !from || !to) return;
    let live = true;
    setCounting(true);
    setErr(null);
    request<Count>(`/plots/count?${qs()}`)
      .then((c) => live && setCount(c))
      .catch((e) => live && setErr((e as Error).message))
      .finally(() => live && setCounting(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, from, to, client, grnUpdated, grnEdited]);

  const tooMany = !!count && count.captures > count.max;
  const close = () => onClose(); // job keeps going on the server
  const run = async () => {
    setStarting(true);
    setErr(null);
    try {
      setJob(await request<Job>(`/plots/jobs?${qs(true)}`, { method: 'POST' }));
    } catch (e) {
      setErr((e as Error).message || 'Could not start');
    } finally {
      setStarting(false);
    }
  };
  const cancel = async () => {
    if (!job) return;
    try {
      await request(`/plots/jobs/${job.id}`, { method: 'DELETE' });
    } catch {
      /* gone already */
    }
    setJob(null);
  };
  const pct = job && job.total ? Math.round((job.done / job.total) * 100) : 0;

  const clients = options?.clients ?? [];

  return (
    <Dialog open={open} onClose={close} fullWidth maxWidth="sm">
      <DialogTitle sx={{ fontWeight: 700, pb: 0.5 }}>Download plotted images</DialogTitle>
      <DialogContent>
        <Typography sx={{ color: colors.muted, mb: 2 }}>
          Photo + field table per capture, one folder per store. Several days picked = one folder per date, stores inside. Images
          marked invalid get a red INVALID tag.
        </Typography>

        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1.5, mt: 1 }}>
          <TextField
            type="date"
            size="small"
            label="From"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            slotProps={{ inputLabel: { shrink: true } }}
          />
          <TextField
            type="date"
            size="small"
            label="To"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            slotProps={{ inputLabel: { shrink: true } }}
          />
          <TextField
            select
            size="small"
            label="Client"
            value={client}
            onChange={(e) => setClient(e.target.value)}
            sx={{ gridColumn: '1 / -1' }}
          >
            <MenuItem value={ALL}>All clients</MenuItem>
            {(client && !clients.includes(client) ? [client, ...clients] : clients).map((c) => (
              <MenuItem key={c} value={c}>
                {clientLabel(c)}
              </MenuItem>
            ))}
          </TextField>
        </Box>

        <Typography sx={{ fontWeight: 600, mt: 2.5 }}>Only include</Typography>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', columnGap: 3 }}>
          <FormControlLabel
            control={<Checkbox size="small" checked={grnUpdated} onChange={(e) => setGrnUpdated(e.target.checked)} />}
            label="GRN uploaded"
          />
          <FormControlLabel
            control={<Checkbox size="small" checked={grnEdited} onChange={(e) => setGrnEdited(e.target.checked)} />}
            label="GRN edited"
          />
        </Box>
        <Typography sx={{ fontSize: 13, color: colors.muted }}>Nothing ticked = every capture in range.</Typography>

        <Typography sx={{ fontWeight: 600, mt: 2.5 }}>Columns in image</Typography>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' } }}>
          {COLS.map((c) => (
            <FormControlLabel
              key={c.key}
              control={
                <Checkbox size="small" checked={cols[c.key]} onChange={(e) => setCols((p) => ({ ...p, [c.key]: e.target.checked }))} />
              }
              label={c.label}
            />
          ))}
        </Box>

        <Box sx={{ mt: 2, bgcolor: colors.brandSoft, color: colors.brandDark, borderRadius: 2, px: 1.5, py: 1, fontWeight: 600 }}>
          {counting
            ? 'Counting…'
            : count
              ? `${count.captures} captures · ${count.stores.length} store${count.stores.length === 1 ? '' : 's'}`
              : USE_MOCK
                ? 'Count not available in demo mode'
                : '—'}
        </Box>
        {!counting && !!count?.noStore && (
          <Alert severity="warning" sx={{ mt: 1.5 }}>
            {count.noStore} capture{count.noStore === 1 ? ' has' : 's have'} no store code (GRN not uploaded, or uploaded before store codes
            were saved). {count.noStore === 1 ? 'It' : 'They'} will go in the <b>NO-STORE</b> folder{from !== to ? ' of each date' : ''} of the same ZIP.
          </Alert>
        )}
        {!picked.length && (
          <Alert severity="warning" sx={{ mt: 1.5 }}>
            Pick at least one column.
          </Alert>
        )}
        {tooMany && (
          <Alert severity="warning" sx={{ mt: 1.5 }}>
            Max {count!.max} captures per download. Pick fewer days or one client.
          </Alert>
        )}
        {job && job.status !== 'cancelled' && (
          <Box sx={{ mt: 2 }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, fontWeight: 600, mb: 0.5 }}>
              <span>
                {running ? 'Making images…' : job.status === 'done' ? `ZIP ready · ${job.name}.zip` : 'Stopped'}
              </span>
              <span>
                {job.done.toLocaleString('en-IN')} / {job.total.toLocaleString('en-IN')} · {pct}%
              </span>
            </Box>
            <LinearProgress
              variant="determinate"
              value={pct}
              color={job.status === 'failed' ? 'error' : 'primary'}
              sx={{ height: 8, borderRadius: 4 }}
            />
            {running && (
              <Typography sx={{ fontSize: 13, color: colors.muted, mt: 1 }}>
                You can close this box and keep working — ZIP saves when ready (keep the app open).
              </Typography>
            )}
            {!!job.failed && (
              <Typography sx={{ fontSize: 13, color: colors.muted, mt: 1 }}>
                {job.failed} image{job.failed === 1 ? '' : 's'} could not be made — listed in failed.txt inside the ZIP.
              </Typography>
            )}
            {job.status === 'failed' && (
              <Alert severity="error" sx={{ mt: 1.5 }}>
                {job.error || 'Could not make the ZIP.'}
              </Alert>
            )}
          </Box>
        )}
        {err && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {err}
          </Alert>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2.5 }}>
        {running && (
          <Button color="error" variant="text" onClick={cancel} sx={{ mr: 'auto' }}>
            Stop
          </Button>
        )}
        <Button color="secondary" variant="outlined" onClick={close}>
          {running ? 'Hide' : 'Close'}
        </Button>
        {job?.status === 'done' && (
          <Button variant="outlined" startIcon={<DownloadIcon />} onClick={() => save(job)}>
            Save this ZIP again
          </Button>
        )}
        <Button
          variant="contained"
          startIcon={<DownloadIcon />}
          onClick={run}
          disabled={busy || counting || !picked.length || (!USE_MOCK && !count?.captures) || tooMany}
        >
          {starting ? 'Starting…' : running ? `Making… ${pct}%` : 'Make ZIP'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

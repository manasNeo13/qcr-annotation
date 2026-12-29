import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  Alert,
  Box,
  Button,
  ButtonBase,
  Chip,
  Collapse,
  LinearProgress,
  Paper,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material';
import InfoIcon from '@mui/icons-material/InfoOutlined';
import HelpIcon from '@mui/icons-material/HelpOutlineOutlined';
import ExpandIcon from '@mui/icons-material/ExpandMore';
import AutoIcon from '@mui/icons-material/AutoAwesomeOutlined';
import DownloadIcon from '@mui/icons-material/FileDownloadOutlined';
import TextIcon from '@mui/icons-material/ArticleOutlined';
import InboxIcon from '@mui/icons-material/InboxOutlined';
import { api } from '../api';
import { useAccess } from '../auth/useAccess';
import DateRangeFilter from '../components/DateRangeFilter';
import { ScopeFilters } from '../components/ListToolbar';
import PageBreadcrumbs from '../components/PageBreadcrumbs';
import { carryParams, useListState } from '../hooks/useListState';
import type { AccCounts, AccField, AccResult, AccSource, AccuracyReport, AccuracyView, StatsFilter } from '../types';
import { colors } from '../theme';
import { clientLabel, NO_CLIENT } from '../utils/clients';
import { rangeLabel } from '../utils/format';
import { downloadCsv, toCsv, toIST, type Cell } from '../utils/editStats';

/** Same layout + numbers as the Flask GT tool /accuracy; "Engine" → "Model". */
const FIELDS: AccField[] = ['mrp', 'mfgDate', 'expiryDate', 'batchNumber'];
const ROWS: (AccField | 'ALL')[] = [...FIELDS, 'ALL'];
const LABEL: Record<AccField | 'ALL', string> = { mrp: 'MRP', mfgDate: 'MFD', expiryDate: 'Expiry', batchNumber: 'Batch', ALL: 'All fields' };
const SOURCES: AccSource[] = ['model', 'grn'];
const SRC_LABEL: Record<AccSource, string> = { model: 'Model', grn: 'Operator (GRN)' };
const ERR_PAGE = 15;

const BLUE = '#1d4ed8';
const AMBER = '#b45309';
const RESULT_SX: Record<AccResult, object> = {
  right: { color: 'success.dark' },
  wrong: { color: 'error.dark', fontWeight: 600 },
  nv_answered: { color: 'error.dark', fontWeight: 600 },
  held: { color: colors.muted },
  nv_abstain: { color: colors.muted },
};

/*
 * Plain-word labels (2026-12-02). OLD_LABELS — revert to these if asked:
 *   With truth | Held (NA) | Coverage | Not-visible: answered / abstained | Near misses
 *   "N 1st-vs-last day" / "N punctuation" | "(not visible)"
 *   Score card line: "{right} / {answered} answered · {held} held (NA)"
 */
const COL = {
  field: { label: 'Field', tip: 'MRP, MFD (made on), Expiry or Batch. "All fields" = the four added up.' },
  source: { label: 'Source', tip: 'Model = what our scan read. Operator (GRN) = what the store person typed in the GRN sheet.' },
  n: { label: 'Has approved value', tip: 'How many fields have an approved (correct) value to check against.' },
  right: { label: 'Right', tip: 'Gave a value and it matches the approved value.' },
  wrong: { label: 'Wrong', tip: 'Gave a value but it does not match the approved value.' },
  held: { label: 'Left blank', tip: 'Gave no value at all. Not counted as right or wrong.' },
  accuracy: { label: 'Accuracy', tip: 'Out of the values given, how many were right. Right ÷ (Right + Wrong). Example: 90 right, 10 wrong = 90%.' },
  coverage: { label: 'Answered %', tip: 'How often a value was given at all. Example: 100 fields, 80 filled in = 80%.' },
  nv: {
    label: 'Not on photo: gave value / left blank',
    tip: 'Fields not printed on the pack (approved value is blank). "Gave value" = filled something in anyway (counted as a mistake). "Left blank" = correctly left empty.',
  },
  near: { label: 'Almost right', tip: 'Wrong only by a small thing: the day of month (1st vs last day), or dots/dashes in the batch.' },
} as const;

/** Column header with ⓘ hover explanation. */
function HeadCell({ col, num }: { col: keyof typeof COL; num?: boolean }) {
  const c = COL[col];
  return (
    <TableCell sx={num ? numSx : undefined}>
      <Tooltip title={c.tip} arrow placement="top">
        <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, cursor: 'help' }}>
          {c.label}
          <InfoIcon sx={{ fontSize: 14, color: colors.subtle }} />
        </Box>
      </Tooltip>
    </TableCell>
  );
}

const HELP_KEY = 'qcr.accuracyHelpClosed';

/** "How to read this page" — open by default, remembers if folded. */
function HowToRead() {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(HELP_KEY) !== '1';
    } catch {
      return true;
    }
  });
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(HELP_KEY, next ? '0' : '1');
    } catch {
      /* ignore */
    }
  };
  const dot = (c: string) => <Box component="span" sx={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', bgcolor: c, mr: 0.75 }} />;
  return (
    <Paper sx={{ mt: 2, border: `1px solid ${colors.border}`, boxShadow: 'none' }}>
      <ButtonBase onClick={toggle} aria-expanded={open} sx={{ width: '100%', justifyContent: 'space-between', px: 2, py: 1.25 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <HelpIcon sx={{ fontSize: 20, color: colors.brandDark }} />
          <Typography sx={{ fontWeight: 700 }}>How to read this page</Typography>
        </Box>
        <ExpandIcon sx={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .2s', color: colors.muted }} />
      </ButtonBase>
      <Collapse in={open}>
        <Box sx={{ px: 2, pb: 2, fontSize: 13.5, color: colors.textDark, '& p': { m: 0, mb: 1 }, maxWidth: 980 }}>
          <p>
            When a capture is <b>approved</b>, its values become the <b>correct answer</b>. This page checks how often two sources got that
            correct answer:
          </p>
          <p>
            {dot(BLUE)}
            <b>Model</b> — what our scan read from the photo. {dot(AMBER)}
            <b>Operator (GRN)</b> — what the store person typed in the GRN sheet.
          </p>
          <p>
            Only captures where the operator <b>changed something in the GRN</b> and that are <b>approved</b> are counted.
          </p>
          <p>
            <b>Sections:</b> <b>Winner</b> = per field, who got it right. <b>All fields / Changed in GRN / Not changed</b> = the same scores, split
            by whether the operator changed that field. <b>Errors</b> = every single mistake; click one to see the photo.
          </p>
          <p style={{ marginBottom: 0 }}>
            Hover the <InfoIcon sx={{ fontSize: 14, verticalAlign: 'middle', color: colors.subtle }} /> next to any column name for what it means.
          </p>
        </Box>
      </Collapse>
    </Paper>
  );
}

const pc = (v: number | null) => (v == null ? '–' : `${v}%`);
/** ISO day → DD/MM/YYYY (as the pack prints it). Other values as is. */
const show = (v: string | null | undefined) => {
  if (!v) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : v;
};
const groupTitle = (k: string) =>
  k === 'ALL'
    ? 'All fields'
    : k === 'EDITED'
      ? 'Only fields the operator changed in GRN'
      : k === 'NOT_EDITED'
        ? 'Fields the operator did not change'
        : `Client ${clientLabel(k.slice(7) || NO_CLIENT)}`;
/** One plain line under each score section title. */
const groupHint = (k: string) =>
  k === 'ALL'
    ? 'Scores for every field of every counted capture. Start here for the overall picture.'
    : k === 'EDITED'
      ? 'Only fields the operator changed in the GRN sheet. Shows who was right when the two disagreed.'
      : k === 'NOT_EDITED'
        ? 'Fields the operator left as the scan read them. Usually high for both, since they agree.'
        : 'Same scores, only for this client.';

const numSx = { textAlign: 'right', whiteSpace: 'nowrap' } as const;
const allRowSx = { '& td': { fontWeight: 700, borderTop: `2px solid ${colors.textDark}` } };

function Box2({ title, hint, children }: { title: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Paper sx={{ overflow: 'hidden', mt: 2 }}>
      <Box sx={{ px: 2, py: 1.5, borderBottom: `1px solid ${colors.border}` }}>
        <Typography variant="h5">{title}</Typography>
        {hint && <Typography sx={{ fontSize: 12.5, color: colors.muted }}>{hint}</Typography>}
      </Box>
      {children}
    </Paper>
  );
}

function Kpi({ name, c }: { name: string; c: AccCounts }) {
  return (
    <Paper sx={{ p: 2, flex: '1 1 200px', minWidth: 0, border: `1px solid ${colors.border}`, boxShadow: 'none' }}>
      <Typography sx={{ fontWeight: 700, color: colors.muted, fontSize: 13 }}>{name} · accuracy</Typography>
      <Typography sx={{ fontSize: 28, fontWeight: 700, color: colors.textDark, lineHeight: 1.2, mt: 0.5 }}>{pc(c.accuracy)}</Typography>
      <Typography sx={{ fontSize: 12.5, color: colors.muted }}>
        Got {c.right} of {c.answered} right · {c.held} left blank
      </Typography>
    </Paper>
  );
}

function WinnerTable({ rep }: { rep: AccuracyReport }) {
  return (
    <Box2
      title="Winner — who matched the approved value"
      hint="For each field: did both get it right, only the Model, only the Operator, or neither? Only fields printed on the pack are counted; a blank answer counts as not right here."
    >
      <TableContainer sx={{ overflowX: 'auto' }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <HeadCell col="field" />
              <TableCell sx={numSx}>Both right</TableCell>
              <TableCell sx={{ ...numSx, color: BLUE }}>Only Model</TableCell>
              <TableCell sx={{ ...numSx, color: AMBER }}>Only operator</TableCell>
              <TableCell sx={{ ...numSx, color: 'error.dark' }}>Neither</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {ROWS.map((fl) => {
              const w = rep.wins[fl];
              if (!w) return null;
              return (
                <TableRow key={fl} sx={fl === 'ALL' ? allRowSx : undefined}>
                  <TableCell>{LABEL[fl]}</TableCell>
                  <TableCell sx={numSx}>{w.both}</TableCell>
                  <TableCell sx={{ ...numSx, color: BLUE }}>{w.model}</TableCell>
                  <TableCell sx={{ ...numSx, color: AMBER }}>{w.grn}</TableCell>
                  <TableCell sx={{ ...numSx, color: 'error.dark' }}>{w.neither}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableContainer>
    </Box2>
  );
}

function GroupBox({ title, hint, g }: { title: string; hint: string; g: AccuracyReport['groups'][string] }) {
  const all = g.ALL;
  return (
    <Box2 title={title} hint={hint}>
      {all && (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.5, p: 2, pb: 0 }}>
          {SOURCES.map((s) => (
            <Kpi key={s} name={SRC_LABEL[s]} c={all[s]} />
          ))}
        </Box>
      )}
      <TableContainer sx={{ overflowX: 'auto', mt: 1 }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <HeadCell col="field" />
              <HeadCell col="source" />
              <HeadCell col="n" num />
              <HeadCell col="right" num />
              <HeadCell col="wrong" num />
              <HeadCell col="held" num />
              <HeadCell col="accuracy" num />
              <HeadCell col="coverage" num />
              <HeadCell col="nv" num />
              <HeadCell col="near" />
            </TableRow>
          </TableHead>
          <TableBody>
            {ROWS.flatMap((fl) =>
              SOURCES.map((s, i) => {
                const c = g[fl]?.[s];
                if (!c) return null;
                return (
                  <TableRow key={`${fl}-${s}`} sx={fl === 'ALL' && i === 0 ? allRowSx : undefined}>
                    <TableCell>{i === 0 ? LABEL[fl] : ''}</TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>{SRC_LABEL[s]}</TableCell>
                    <TableCell sx={numSx}>{c.n}</TableCell>
                    <TableCell sx={numSx}>{c.right}</TableCell>
                    <TableCell sx={numSx}>{c.wrong}</TableCell>
                    <TableCell sx={{ ...numSx, color: colors.muted }}>{c.held}</TableCell>
                    <TableCell sx={{ ...numSx, fontWeight: 700 }}>{pc(c.accuracy)}</TableCell>
                    <TableCell sx={numSx}>{pc(c.coverage)}</TableCell>
                    <TableCell sx={numSx}>
                      {c.nv_answered} / {c.nv_abstain}
                    </TableCell>
                    <TableCell sx={{ color: colors.muted, whiteSpace: 'nowrap' }}>
                      {[c.day_conv ? `${c.day_conv} only day of month off` : '', c.punct ? `${c.punct} only dots/dashes off` : ''].filter(Boolean).join(' · ')}
                    </TableCell>
                  </TableRow>
                );
              }),
            )}
          </TableBody>
        </Table>
      </TableContainer>
    </Box2>
  );
}

function ErrorsTable({ rep, onOpen }: { rep: AccuracyReport; onOpen: (id: string) => void }) {
  const [page, setPage] = useState(0);
  const list = rep.mismatches;
  const last = Math.max(0, Math.ceil(list.length / ERR_PAGE) - 1);
  const p = Math.min(page, last);
  return (
    <Box2
      title={`Errors (${list.length})`}
      hint="Every field where the Model or the Operator got it wrong. Red = wrong, grey = left blank. Click a row to open the capture and see the photo."
    >
      <TableContainer sx={{ overflowX: 'auto' }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>No.</TableCell>
              <TableCell>Client</TableCell>
              <TableCell>EAN</TableCell>
              <TableCell>Field</TableCell>
              <TableCell>Approved value</TableCell>
              {SOURCES.map((s) => (
                <TableCell key={s}>{SRC_LABEL[s]}</TableCell>
              ))}
              <TableCell>Approved by</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {list.slice(p * ERR_PAGE, (p + 1) * ERR_PAGE).map((m, i) => (
              <TableRow
                key={`${m.id}-${m.field}`}
                hover
                tabIndex={0}
                role="link"
                aria-label={`Open capture ${p * ERR_PAGE + i + 1}, ${LABEL[m.field]}`}
                onClick={() => onOpen(m.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpen(m.id);
                  }
                }}
                sx={{ cursor: 'pointer' }}
              >
                <TableCell sx={{ color: colors.muted, fontWeight: 600 }}>{p * ERR_PAGE + i + 1}</TableCell>
                <TableCell>{clientLabel(m.client || NO_CLIENT)}</TableCell>
                <TableCell>{m.ean || '—'}</TableCell>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>
                  {LABEL[m.field]}
                  {m.edited && <Box component="span" sx={{ color: colors.muted }}> (edited)</Box>}
                </TableCell>
                <TableCell sx={{ fontWeight: 700 }}>{m.truth == null ? '(not on photo)' : show(m.truth)}</TableCell>
                {SOURCES.map((s) => (
                  <TableCell key={s} sx={RESULT_SX[m.vals[s][1]]}>
                    {show(m.vals[s][0]) || '—'}
                  </TableCell>
                ))}
                <TableCell sx={{ color: colors.muted }}>{m.by ?? '—'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      {list.length > ERR_PAGE && (
        <TablePagination
          component="div"
          count={list.length}
          page={p}
          rowsPerPage={ERR_PAGE}
          rowsPerPageOptions={[]}
          onPageChange={(_, n) => setPage(n)}
          sx={{ borderTop: `1px solid ${colors.border}` }}
        />
      )}
    </Box2>
  );
}

/** Plain-text report (same lines as the Flask tool's /accuracy.txt). */
function reportText(rep: AccuracyReport, when: string) {
  const pad = (v: Cell, n: number, right = true) => (right ? String(v ?? '').padStart(n) : String(v ?? '').padEnd(n));
  const L = [
    `QCR captures ${when} - Model and GRN accuracy vs approved values (${rep.approved} of ${rep.total} ${poolName(rep)} captures approved)`,
    'accuracy = right / (right + wrong); blank = no value given, not counted | answered% = values given / fields with an approved value',
  ];
  for (const gk of rep.order) {
    L.push('', `=== ${groupTitle(gk)}`);
    L.push(`${pad('field', 10, false)}| ${pad('source', 15, false)}| ${pad('approved', 8)} ${pad('right', 6)} ${pad('wrong', 6)} ${pad('blank', 5)} | ${pad('accuracy', 8)} ${pad('answered%', 9)} | notes`);
    for (const fl of ROWS) {
      for (const s of SOURCES) {
        const c = rep.groups[gk]?.[fl]?.[s];
        if (!c) continue;
        const notes = [
          c.nv_answered ? `${c.nv_answered} gave a value where nothing is on the photo` : '',
          c.day_conv ? `${c.day_conv} wrong only by day of month` : '',
          c.punct ? `${c.punct} wrong only by dots/dashes` : '',
        ].filter(Boolean);
        L.push(
          `${pad(LABEL[fl], 10, false)}| ${pad(SRC_LABEL[s], 15, false)}| ${pad(c.n, 8)} ${pad(c.right, 6)} ${pad(c.wrong, 6)} ${pad(c.held, 5)} | ${pad(pc(c.accuracy), 8)} ${pad(pc(c.coverage), 9)} | ${notes.join('; ')}`,
        );
      }
    }
  }
  if (Object.keys(rep.wins).length) {
    L.push('', '=== Winner (fields with a value): field | both right | only model | only operator | neither');
    for (const fl of ROWS) {
      const w = rep.wins[fl];
      if (w) L.push(`${pad(LABEL[fl], 10, false)}| ${pad(w.both, 5)} | ${pad(w.model, 5)} | ${pad(w.grn, 5)} | ${pad(w.neither, 5)}`);
    }
  }
  return L.join('\n');
}

function downloadText(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** CSV: one row per approved capture — approved values, winner, per-field right/wrong for each source. */
function accuracyCsv(rep: AccuracyReport) {
  const head: Cell[] = [
    'Capture',
    'Client',
    'EAN',
    ...FIELDS.map((f) => `Approved ${LABEL[f]}`),
    ...FIELDS.map((f) => `Model ${LABEL[f]}`),
    ...FIELDS.map((f) => `GRN ${LABEL[f]}`),
    ...FIELDS.map((f) => `GRN changed ${LABEL[f]}`),
    ...FIELDS.map((f) => `Winner ${LABEL[f]}`),
    ...FIELDS.flatMap((f) => SOURCES.map((s) => `${LABEL[f]} ${s === 'model' ? 'Model' : 'GRN'} vs approved`)),
    'Approved by',
    'Approved at (IST)',
  ];
  const lines: Cell[][] = [head];
  rep.rows.forEach((r, i) => {
    lines.push([
      i + 1,
      clientLabel(r.client || NO_CLIENT),
      r.ean,
      ...FIELDS.map((f) => (r.fields[f].truth ? show(r.fields[f].truth) : 'NOT_VISIBLE')),
      ...FIELDS.map((f) => show(r.fields[f].vals.model[0])),
      ...FIELDS.map((f) => show(r.fields[f].vals.grn[0])),
      ...FIELDS.map((f) => (r.fields[f].edited ? 'yes' : '')),
      ...FIELDS.map((f) => (r.fields[f].winner === 'na' ? 'NA (not visible)' : r.fields[f].winner)),
      ...FIELDS.flatMap((f) => SOURCES.map((s) => r.fields[f][s])),
      r.by ?? '',
      toIST(r.at),
    ]);
  });
  return toCsv(lines);
}

/** "GRN-edited" (operator changed a value) or "GRN-updated" (any GRN uploaded, auto approved included). */
const poolName = (rep: AccuracyReport) => (rep.view === 'all' ? 'GRN-updated' : 'GRN-edited');

const VIEW_KEY = 'accuracy.view';
const readView = (): AccuracyView => {
  try {
    return sessionStorage.getItem(VIEW_KEY) === 'all' ? 'all' : 'edited';
  } catch {
    return 'edited';
  }
};

/** Model and GRN vs approved values (ground truth). Approved captures only, capture day (IST). */
export default function AccuracyPage() {
  const state = useListState();
  const navigate = useNavigate();
  const { can } = useAccess();
  const { params, filter, latest, needDefaultDate, setRange } = state;
  const sf: StatsFilter = { from: filter.from, to: filter.to, client: filter.client };
  const [view, setViewState] = useState<AccuracyView>(readView);
  const setView = (v: AccuracyView) => {
    setViewState(v);
    try {
      sessionStorage.setItem(VIEW_KEY, v);
    } catch {
      /* private mode */
    }
  };

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['accuracy', sf, view],
    queryFn: () => api.getAccuracy(sf, view),
    placeholderData: keepPreviousData,
    enabled: !needDefaultDate,
  });
  const loading = isLoading || needDefaultDate;
  const when = rangeLabel(filter.from, filter.to);
  const tag = `${filter.from ? (filter.to && filter.to !== filter.from ? `${filter.from}_${filter.to}` : filter.from) : 'all'}${view === 'all' ? '_grn-updated' : ''}`;

  // Detail page: prev/next walks approved captures in this range; Back returns here.
  const open = (id: string) => {
    const qs = carryParams(params, ['q', 'status', 'changed', 'editor', 'day', 'grnEdited', 'sdkEdited', 'grnUpdated', 'autoApproved', 'invalid', 'reason', 'todo'], { approved: '1', src: 'accuracy' });
    navigate(`/documents/${encodeURIComponent(id)}?${qs}`);
  };
  // Client groups only help when more than one client is in the report.
  const order = data ? data.order.filter((k) => !k.startsWith('client:') || data.order.filter((x) => x.startsWith('client:')).length > 1) : [];

  return (
    <Box className="nq-fade-up">
      <PageBreadcrumbs items={[{ label: 'Accuracy' }]} />

      <Paper sx={{ overflow: 'hidden' }}>
        <Box sx={{ p: { xs: 1.5, sm: 2 }, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
          <DateRangeFilter from={filter.from} to={filter.to} latest={latest} scope={state.scope} onChange={(a, b) => setRange(a, b)} />
          <ScopeFilters state={state} />
          <ToggleButtonGroup
            size="small"
            exclusive
            value={view}
            onChange={(_, v: AccuracyView | null) => v && setView(v)}
            aria-label="Which captures"
          >
            <Tooltip title="Only captures where the operator changed a value in GRN">
              <ToggleButton value="edited">GRN edited</ToggleButton>
            </Tooltip>
            <Tooltip title="Every capture with GRN uploaded — auto-approved ones included">
              <ToggleButton value="all">All GRN updated</ToggleButton>
            </Tooltip>
          </ToggleButtonGroup>
          <Box sx={{ flex: 1 }} />
          <Button
            variant="outlined"
            color="secondary"
            startIcon={<TextIcon />}
            disabled={!data?.approved}
            onClick={() => data && downloadText(`accuracy_${tag}.txt`, reportText(data, when))}
          >
            Plain-text report
          </Button>
          {can('export_csv') && (
            <Button
              variant="outlined"
              color="secondary"
              startIcon={<DownloadIcon />}
              disabled={!data?.approved}
              onClick={() => data && downloadCsv(`accuracy_${tag}.csv`, accuracyCsv(data))}
            >
              CSV with per-field right/wrong
            </Button>
          )}
        </Box>
        <Box sx={{ height: 3 }}>{isFetching && !isLoading && <LinearProgress sx={{ height: 3 }} />}</Box>
      </Paper>

      {isError ? (
        <Alert
          severity="error"
          sx={{ mt: 2 }}
          action={
            <Button color="inherit" size="small" onClick={() => refetch()}>
              Retry
            </Button>
          }
        >
          {(error as Error)?.message || 'Could not load accuracy.'}
        </Alert>
      ) : loading || !data ? (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.5, mt: 2 }}>
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} variant="rounded" height={160} sx={{ flex: '1 1 100%' }} />
          ))}
        </Box>
      ) : (
        <>
          <Box sx={{ mt: 2.5 }}>
            <Typography variant="h4" sx={{ fontWeight: 700 }}>
              Model and GRN compared to approved values
            </Typography>
            <Typography sx={{ fontSize: 13, color: colors.muted, mt: 0.5, maxWidth: 980 }}>
              {data.approved} of {data.total} {poolName(data)} captures approved · captured {when}
              {data.approved < data.total ? ' — partial results, will change as more captures get approved' : ''}.
              {data.invalidSkipped ? ` ${data.invalidSkipped.toLocaleString('en-IN')} marked invalid, left out.` : ''}
            </Typography>
            {!!data.autoIncluded && (
              <Chip
                icon={<AutoIcon />}
                label={`${data.autoIncluded.toLocaleString('en-IN')} auto-approved capture${data.autoIncluded === 1 ? '' : 's'} included — scan matched GRN on all fields`}
                sx={{ mt: 1, fontWeight: 600, bgcolor: colors.brandSoft, color: colors.brandDark, '& .MuiChip-icon': { color: colors.brandDark } }}
              />
            )}
            {!!data.autoSkipped && (
              <Chip
                icon={<AutoIcon />}
                label={`${data.autoSkipped.toLocaleString('en-IN')} auto-approved capture${data.autoSkipped === 1 ? '' : 's'} not counted — scan matched GRN on all fields`}
                sx={{ mt: 1, fontWeight: 600, bgcolor: colors.brandSoft, color: colors.brandDark, '& .MuiChip-icon': { color: colors.brandDark } }}
              />
            )}
          </Box>
          <HowToRead />

          {!data.approved ? (
            <Paper sx={{ mt: 2, py: 8, px: 3, textAlign: 'center', color: 'text.secondary' }}>
              <InboxIcon sx={{ fontSize: 48, color: colors.subtle }} />
              <Typography variant="h5" sx={{ mt: 1 }}>
                No approved {poolName(data)} captures in this range
              </Typography>
              <Typography>Approve captures on the capture page, or pick another date or client.</Typography>
            </Paper>
          ) : (
            <>
              <WinnerTable rep={data} />
              {order.map((gk) => (
                <GroupBox key={gk} title={groupTitle(gk)} hint={groupHint(gk)} g={data.groups[gk]} />
              ))}
              {data.mismatches.length > 0 && <ErrorsTable key={JSON.stringify(sf)} rep={data} onOpen={open} />}
            </>
          )}
        </>
      )}
    </Box>
  );
}

/**
 * Capture page (stream layout): video (stream captures) or photos on the left with "Your reading" boxes under it;
 * Metadata and GRN Data hidden on the right until opened, so the reader types what they see first.
 * Old captures without a stream → photos only.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link as RouterLink, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  Alert,
  Box,
  InputBase,
  Button,
  CircularProgress,
  Dialog,
  DialogContent,
  DialogTitle,
  IconButton,
  InputAdornment,
  Menu,
  MenuItem,
  Paper,
  Skeleton,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import CheckIcon from '@mui/icons-material/Check';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import ArrowForwardIcon from '@mui/icons-material/ArrowForward';
import KeyboardIcon from '@mui/icons-material/KeyboardOutlined';
import VideocamIcon from '@mui/icons-material/VideocamOutlined';
import PhotoIcon from '@mui/icons-material/PhotoLibraryOutlined';
import BlockIcon from '@mui/icons-material/Block';
import InvalidIcon from '@mui/icons-material/HideImageOutlined';
import { api } from '../api';
import { useAuth } from '../auth/AuthContext';
import { useAccess } from '../auth/useAccess';
import ApproveControl from '../components/ApproveControl';
import HistoryPanel from '../components/HistoryPanel';
import ImageViewer from '../components/ImageViewer';
import RevealPanel, { type RevealRow } from '../components/RevealPanel';
import StatusChip from '../components/StatusChip';
import RecapturedTag from '../components/RecapturedTag';
import InvalidTag from '../components/InvalidTag';
import StreamPlayer, { type StreamPlayerHandle } from '../components/StreamPlayer';
import PageBreadcrumbs, { type Crumb } from '../components/PageBreadcrumbs';
import { accuracyPath, readDay, readFilter, statsPath } from '../hooks/useListState';
import type { DocMetadata, DocumentItem, InvalidReason } from '../types';
import { annotationPath, batchLabel, eanLabel } from '../utils/annotation';
import { formatDate, formatDateTime, formatMRP } from '../utils/format';
import { INVALID_REASONS } from '../utils/invalid';
import { metadataSchema } from '../utils/validation';
import { colors } from '../theme';

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isMac ? '⌘' : 'Ctrl';

const SHORTCUTS: [string, string][] = [
  ['← / →', 'Previous / next capture'],
  ['E', 'Type your reading (first box)'],
  ['V', 'Switch video / photos'],
  ['Space', 'Play / pause video'],
  ['M / G', 'Show / hide Metadata / GRN Data'],
  [`${MOD} + S`, 'Submit values (approves them)'],
  [`${MOD} + Enter`, 'Submit values & next capture'],
  ['Esc', 'Leave the box · back to list'],
  ['?', 'Show shortcuts'],
];

/* ---------- reading (typed values) ---------- */

type Key = 'mrp' | 'batch' | 'exp' | 'mfd';
type Vals = Record<Key, string>;
const EMPTY: Vals = { mrp: '', batch: '', exp: '', mfd: '' };
/** Box ticked "Blank" = field not on photo → saved empty (even if metadata has a value). */
const NO_BLANKS: Record<Key, boolean> = { mrp: false, batch: false, exp: false, mfd: false };
const FIELDS: { key: Key; label: string; meta: keyof DocMetadata }[] = [
  { key: 'mrp', label: 'MRP', meta: 'mrp' },
  { key: 'batch', label: 'Batch number', meta: 'batchNumber' },
  { key: 'mfd', label: 'Manufacturing date', meta: 'mfgDate' },
  { key: 'exp', label: 'Expiry date', meta: 'expiryDate' },
];

/** Same meaning? MRP ±0.01, batch ignores spaces/case, dates by day. */
function same(k: Key, a: unknown, b: unknown) {
  const s = (v: unknown) => (v == null ? '' : String(v).trim());
  if (!s(a) || !s(b)) return s(a) === s(b);
  if (k === 'mrp') return Math.abs(Number(s(a)) - Number(s(b))) < 0.01;
  if (k === 'batch') return s(a).replace(/\s+/g, '').toUpperCase() === s(b).replace(/\s+/g, '').toUpperCase();
  return s(a).slice(0, 10) === s(b).slice(0, 10);
}
const show = (k: Key, v: unknown) => {
  if (v == null || String(v).trim() === '') return '';
  if (k === 'mrp') return formatMRP(Number(v));
  if (k === 'exp' || k === 'mfd') return formatDate(String(v));
  return String(v);
};
const metaVal = (m: DocMetadata, k: Key) => m[FIELDS.find((f) => f.key === k)!.meta];

/** Media height: video / photos + the 4 boxes fit without scrolling. */
const AMBER = { bg: '#fffbeb', border: '#fcd34d', value: '#b45309' };
const STAGE_H = { xs: '36vh', md: 'clamp(240px, calc(100dvh - 420px), 620px)' };

function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontWeight: 700 }}>Keyboard shortcuts</DialogTitle>
      <DialogContent>
        <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: 'auto 1fr', rowGap: 1.25, columnGap: 2, m: 0 }}>
          {SHORTCUTS.map(([k, label]) => (
            <Box key={k} sx={{ display: 'contents' }}>
              <Box component="dt" sx={{ m: 0 }}>
                <Box
                  component="kbd"
                  sx={{
                    fontFamily: 'ui-monospace, monospace',
                    fontSize: 12,
                    px: 0.75,
                    py: 0.25,
                    borderRadius: '6px',
                    border: `1px solid ${colors.borderStrong}`,
                    bgcolor: colors.surface2,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {k}
                </Box>
              </Box>
              <Box component="dd" sx={{ m: 0, fontSize: 14, color: colors.textPrimary }}>
                {label}
              </Box>
            </Box>
          ))}
        </Box>
      </DialogContent>
    </Dialog>
  );
}


/**
 * "No. 501 / 2,000" — click and type a number to jump there.
 * No. 1 = oldest in the list → numbers don't move when new captures arrive on top.
 */
/**
 * "No. 501 / 2,780" — click → type a number → jump. Count comes from the list row you opened (no call);
 * unknown (page reloaded) → first click asks the server once (onNeedTotal).
 */
function JumpBox({
  serial,
  total,
  onJump,
  onNeedTotal,
}: {
  serial: number | null;
  total: number;
  onJump: (n: number) => Promise<boolean>;
  onNeedTotal: () => Promise<number | null>;
}) {
  const [typing, setTyping] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const startTyping = async () => {
    if (!total) {
      setBusy(true);
      const t = await onNeedTotal();
      setBusy(false);
      if (!t) return;
    }
    setTyping(serial ? String(serial) : '');
  };
  const submit = async () => {
    const n = Number(typing);
    if (!Number.isInteger(n) || n < 1 || n > total) {
      toast.error(total ? `Enter a number from 1 to ${total.toLocaleString()}` : 'No captures in this list');
      return;
    }
    setBusy(true);
    const ok = await onJump(n);
    setBusy(false);
    if (ok) setTyping(null);
  };
  if (typing !== null) {
    return (
      <Box
        component="form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        sx={{ display: 'flex', alignItems: 'center', gap: 0.5, px: 0.5 }}
      >
        <InputBase
          autoFocus
          value={typing}
          disabled={busy}
          onChange={(e) => setTyping(e.target.value.replace(/\D/g, '').slice(0, 9))}
          onBlur={() => !busy && setTyping(null)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setTyping(null);
            }
          }}
          inputProps={{ inputMode: 'numeric', 'aria-label': 'Go to number' }}
          placeholder="No."
          sx={{
            width: 64,
            fontSize: 13,
            fontWeight: 600,
            '& input': { textAlign: 'center', p: '2px 4px', border: `1px solid ${colors.primary}`, borderRadius: '6px' },
          }}
        />
        <Typography sx={{ fontSize: 13, color: colors.muted, whiteSpace: 'nowrap' }}>/ {total.toLocaleString()}</Typography>
      </Box>
    );
  }
  return (
    <Tooltip title="Type a number to jump there">
      <Box
        component="button"
        type="button"
        disabled={busy}
        onClick={() => void startTyping()}
        sx={{
          fontSize: 13,
          fontWeight: 600,
          color: colors.muted,
          px: 0.75,
          py: 0.5,
          minWidth: 64,
          textAlign: 'center',
          whiteSpace: 'nowrap',
          bgcolor: 'transparent',
          border: 0,
          borderRadius: '6px',
          cursor: busy ? 'progress' : 'text',
          fontFamily: 'inherit',
          '&:hover': { bgcolor: colors.brandSoft, color: colors.brandDark },
        }}
      >
        {busy ? 'Finding…' : serial ? `No. ${serial.toLocaleString()} / ${total.toLocaleString()}` : total ? `– / ${total.toLocaleString()}` : 'Go to No.'}
      </Box>
    </Tooltip>
  );
}

/** Place in the list: No. 1 = oldest capture in the filter. serial 0 = not in this list any more. */
type NavPos = { serial: number; total: number };

/** Remount per id → typed values / open panels reset on prev/next. */
export default function DocumentDetailPage() {
  const { id = '' } = useParams();
  return <DocumentDetail key={id} id={id} />;
}

function DocumentDetail({ id }: { id: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  // Came from Annotation drill-down → ean + batch in URL; prev/next stays inside that batch.
  const ean = params.get('ean') ?? undefined;
  const batch = params.get('batch') ?? undefined;
  const fromAnnotation = !!(ean && batch);
  // Edit Stats "By capture day" drill → that single day.
  const day = readDay(params);
  const base = readFilter(params);
  const filter = { ...base, ...(day && base.changed ? { from: day, to: day } : {}), ean, batch };
  const fromStats = !fromAnnotation && !!filter.changed;
  const fromAccuracy = !fromAnnotation && !fromStats && params.get('src') === 'accuracy';
  const listSearch = params.toString();
  // Back target = list this capture was opened from.
  const listParams = new URLSearchParams(params);
  listParams.delete('ean');
  listParams.delete('batch');
  const backTo = fromAnnotation
    ? annotationPath(ean, batch, listParams)
    : fromStats
      ? statsPath(params)
      : fromAccuracy
        ? accuracyPath(params)
        : `/documents${listSearch ? `?${listSearch}` : ''}`;
  const upParams = new URLSearchParams(listParams);
  upParams.delete('page');
  upParams.delete('q');
  const crumbs: Crumb[] = fromAnnotation
    ? [
        { label: 'Annotation', to: annotationPath(undefined, undefined, upParams) },
        { label: `EAN ${eanLabel(ean!)}`, to: annotationPath(ean, undefined, upParams) },
        { label: `Batch ${batchLabel(batch!)}`, to: backTo },
        { label: 'Capture' },
      ]
    : fromStats
      ? [{ label: 'Edit Stats', to: backTo }, { label: 'Capture' }]
      : fromAccuracy
        ? [{ label: 'Accuracy', to: backTo }, { label: 'Capture' }]
        : [{ label: 'Annotation Table', to: backTo }, { label: 'Capture' }];
  const qc = useQueryClient();
  const { user } = useAuth();
  const { can } = useAccess();
  const [photoTools, setPhotoTools] = useState<HTMLElement | null>(null);
  const canEditCaptures = can('edit_capture');
  // Full-screen photo + video/photos choice stay while stepping through captures.
  const navState = location.state as { full?: boolean; mode?: 'video' | 'images'; focus?: boolean; pos?: NavPos } | null;
  // Where this capture sits in the list (No. 1 = oldest). From the list row / last step; learned on demand otherwise.
  const [pos, setPos] = useState<NavPos | null>(() => navState?.pos ?? null);
  const [full, setFull] = useState(() => !!navState?.full);
  const fullRef = useRef(full);
  useEffect(() => {
    fullRef.current = full;
  }, [full]);
  const [help, setHelp] = useState(false);

  // Typed reading + which hidden panels are open.
  const [vals, setVals] = useState<Vals>(EMPTY);
  const [blanks, setBlanks] = useState<Record<Key, boolean>>(NO_BLANKS);
  const [errs, setErrs] = useState<Partial<Record<Key, string>>>({});
  const [open, setOpen] = useState({ meta: false, grn: false });
  const [sent, setSent] = useState(false);
  const firstRef = useRef<HTMLInputElement>(null);
  const afterSave = useRef<'next' | null>(null);
  const player = useRef<StreamPlayerHandle>(null);
  const filled = FIELDS.filter((f) => blanks[f.key] || vals[f.key].trim()).length;
  const dirty = filled > 0 && !sent;

  const {
    data: doc,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['document', id],
    queryFn: () => api.getDocument(id),
  });
  const frames = doc?.stream?.frames;
  const hasVideo = !!frames?.length;
  const [mode, setMode] = useState<'video' | 'images'>(() => navState?.mode ?? 'video');
  // Newer scans: video only → no video / photos switch.
  const canSwitch = hasVideo && !!doc?.imageUrl;
  const media = hasVideo && (mode === 'video' || !canSwitch) ? 'video' : 'images';
  // New scan without a saved result → nothing to edit.
  const canEdit = canEditCaptures && !doc?.noResult;

  // "Submit & next" → cursor straight into the first box.
  const loaded = !!doc;
  useEffect(() => {
    if (navState?.focus && loaded) firstRef.current?.focus();
  }, [navState?.focus, loaded]);

  const modeRef = useRef(mode);
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  /** Open another capture of this list (focus = cursor in the first box). */
  const openCapture = useCallback(
    (target: string, focus = false, to: NavPos | null = null) =>
      navigate(`/documents/${encodeURIComponent(target)}${listSearch ? `?${listSearch}` : ''}`, {
        state: { focus, full: fullRef.current, mode: modeRef.current, pos: to ?? undefined },
      }),
    [navigate, listSearch],
  );

  /**
   * Prev / next: asked only when clicked (no call on open). fresh = after a save (order may have changed).
   * → true when it moved.
   */
  const [stepping, setStepping] = useState<'prev' | 'next' | null>(null);
  const filterKey = JSON.stringify(filter);
  const lookup = useCallback(
    async (fresh = false) => {
      const f = JSON.parse(filterKey);
      const nb = await qc.fetchQuery({ queryKey: ['neighbors', id, f], queryFn: () => api.getNeighbors(id, f), staleTime: fresh ? 0 : 60_000 });
      if (nb.index >= 0) setPos({ serial: nb.total - nb.index, total: nb.total });
      return nb;
    },
    [qc, id, filterKey],
  );
  const step = useCallback(
    async (dir: 'prev' | 'next', { focus = false, fresh = false } = {}) => {
      setStepping(dir);
      try {
        const nb = await lookup(fresh);
        const target = dir === 'next' ? nb.nextId : nb.prevId;
        if (!target) {
          toast(dir === 'next' ? 'This is the last capture in the list' : 'This is the first capture in the list');
          return false;
        }
        // gap = this capture left the list (finished) → neighbours sit right around its old place.
        const at = nb.index >= 0 ? nb.index + (dir === 'next' ? 1 : -1) : nb.gap != null ? nb.gap - (dir === 'next' ? 0 : 1) : -1;
        openCapture(target, focus, at >= 0 ? { serial: nb.total - at, total: nb.total } : null);
        return true;
      } catch (e) {
        toast.error((e as Error).message || 'Could not open the next capture');
        return false;
      } finally {
        setStepping(null);
      }
    },
    [lookup, openCapture],
  );
  const stepRef = useRef(step);
  useEffect(() => {
    stepRef.current = step;
  }, [step]);
  // Known ends of the list → arrow off (unknown → on, server decides).
  const canPrev = !pos || pos.serial < pos.total;
  const canNext = !pos || pos.serial > 1;

  const mutation = useMutation({
    mutationFn: (m: DocMetadata) => api.updateDocument(id, m, user?.name || user?.email || 'unknown'),
    onSuccess: (updated: DocumentItem) => {
      qc.setQueryData(['document', id], updated);
      qc.invalidateQueries({ queryKey: ['documents'] });
      qc.invalidateQueries({ queryKey: ['groups'] });
      qc.invalidateQueries({ queryKey: ['edit-stats'] });
      setSent(true);
      setOpen({ meta: true, grn: true }); // compare what was typed
      toast.success(updated.approval?.source === 'typed' && !updated.approval.stale ? 'Saved & approved' : 'Values saved');
      if (afterSave.current === 'next') void stepRef.current('next', { focus: true, fresh: true });
      afterSave.current = null;
    },
    onError: (e: Error) => {
      afterSave.current = null;
      toast.error(e.message || 'Update failed');
    },
  });

  // "Invalid data": left out of edit stats + accuracy. Marked → next capture; undo stays here.
  const [invalidMenu, setInvalidMenu] = useState<HTMLElement | null>(null);
  const invalidMutation = useMutation({
    mutationFn: (v: { invalid: boolean; reason?: InvalidReason }) => api.setInvalid(id, v.invalid, v.reason),
    onSuccess: (updated: DocumentItem, v) => {
      qc.setQueryData(['document', id], updated);
      for (const k of ['documents', 'groups', 'edit-stats', 'accuracy']) qc.invalidateQueries({ queryKey: [k] });
      toast.success(v.invalid ? 'Marked as invalid data' : 'Data is valid again');
      if (!v.invalid) return;
      setVals(EMPTY);
      setBlanks(NO_BLANKS);
      setErrs({});
      void stepRef.current('next', { focus: true, fresh: true });
    },
    onError: (e: Error) => toast.error(e.message || 'Could not save'),
  });
  const markInvalid = (reason?: InvalidReason) => {
    setInvalidMenu(null);
    invalidMutation.mutate({ invalid: true, reason });
  };
  const busy = mutation.isPending || invalidMutation.isPending;

  const go = useCallback(
    (dir: 'prev' | 'next') => {
      if (stepping || (dir === 'prev' ? !canPrev : !canNext)) return;
      if (dirty && !window.confirm('Discard the values you typed?')) return;
      void step(dir);
    },
    [dirty, step, stepping, canPrev, canNext],
  );

  /** All 4 boxes needed (value or "Blank") → light checks → save. GRN captures: backend approves the reading. */
  const submit = useCallback(
    (next: boolean) => {
      if (!doc || busy || !canEdit) return;
      if (doc.invalid) {
        if (next) void step('next', { focus: true });
        return;
      }
      if (!filled) {
        if (next) return void step('next', { focus: true });
        toast.error('Fill all 4 boxes — type a value or press ⦸ for blank');
        firstRef.current?.focus();
        return;
      }
      const missing = FIELDS.filter((f) => !blanks[f.key] && !vals[f.key].trim());
      if (missing.length) {
        setErrs(Object.fromEntries(missing.map((f) => [f.key, 'Type a value or press ⦸ for blank'])));
        toast.error(`Fill all 4 boxes — ${missing.map((f) => f.label).join(', ')} still empty`);
        return;
      }
      const pick = (k: Key) => (blanks[k] ? '' : vals[k].trim());
      const form = { mfgDate: pick('mfd'), expiryDate: pick('exp'), batchNumber: pick('batch'), mrp: pick('mrp') };
      const res = metadataSchema.safeParse(form);
      if (!res.success) {
        const e: Partial<Record<Key, string>> = {};
        for (const i of res.error.issues) {
          const f = FIELDS.find((x) => x.meta === i.path[0]);
          if (f && !e[f.key]) e[f.key] = i.message;
        }
        setErrs(e);
        toast.error(Object.values(e)[0] ?? 'Check the values');
        return;
      }
      setErrs({});
      const meta: DocMetadata = {
        mfgDate: form.mfgDate,
        expiryDate: form.expiryDate,
        batchNumber: form.batchNumber.trim().toUpperCase(),
        mrp: form.mrp.trim() ? Math.round(Number(form.mrp) * 100) / 100 : null,
      };
      // Always sent, even when equal to current values: submitting approves the reading.
      afterSave.current = next ? 'next' : null;
      mutation.mutate(meta);
    },
    [doc, mutation, busy, canEdit, filled, vals, blanks, step],
  );

  const back = useCallback(() => {
    if (dirty && !window.confirm('Discard the values you typed?')) return;
    navigate(backTo);
  }, [dirty, navigate, backTo]);

  // Keyboard (see SHORTCUTS). Ctrl/⌘ combos work inside boxes; plain keys don't (typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('[role=dialog]') && !t.closest('[data-viewer-full]')) return;
      if (t.closest('[role=menu]')) return; // "Invalid data" menu handles its own keys
      const mod = e.ctrlKey || e.metaKey;
      if (fullRef.current && e.key === 'Escape') return; // full screen closes itself
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        submit(false);
        return;
      }
      if (mod && e.key === 'Enter') {
        e.preventDefault();
        submit(true);
        return;
      }
      if (t.closest('input, textarea, select, [contenteditable=true]')) {
        if (e.key === 'Escape') (t as HTMLInputElement).blur();
        return;
      }
      if (e.altKey || mod) return;
      const k = e.key.toLowerCase();
      if (e.key === 'ArrowLeft') go('prev');
      else if (e.key === 'ArrowRight') go('next');
      else if (k === 'e' && canEdit && doc) {
        e.preventDefault();
        firstRef.current?.focus();
      } else if (e.key === ' ' && media === 'video' && !t.closest('button, a, [role=button], [role=slider]')) {
        e.preventDefault();
        player.current?.toggle();
      } else if (k === 'v' && canSwitch) setMode((m) => (m === 'video' ? 'images' : 'video'));
      else if (k === 'm') setOpen((o) => ({ ...o, meta: !o.meta }));
      else if (k === 'g' && doc?.grnData) setOpen((o) => ({ ...o, grn: !o.grn }));
      else if (e.key === 'Escape') back();
      else if (e.key === '?') setHelp(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go, submit, back, canEdit, doc, media, canSwitch]);

  const setVal = (k: Key) => (e: { target: { value: string } }) => {
    setSent(false);
    setErrs((x) => ({ ...x, [k]: undefined }));
    setVals((v) => ({ ...v, [k]: k === 'batch' ? e.target.value.toUpperCase() : e.target.value }));
  };
  /** Tick / untick "Blank" (not on photo) for one box. */
  const toggleBlank = (k: Key) => {
    setSent(false);
    setErrs((x) => ({ ...x, [k]: undefined }));
    setVals((v) => ({ ...v, [k]: '' }));
    setBlanks((b) => ({ ...b, [k]: !b[k] }));
  };
  /** Box props shared by the 4 boxes: Blank toggle at the end, read-only while blank. */
  const boxProps = (k: Key, label: string, date = false) => ({
    label,
    required: true, // label gets * (form is noValidate: our own check)
    type: date && !blanks[k] ? 'date' : 'text',
    value: blanks[k] ? '' : vals[k],
    placeholder: blanks[k] ? 'Blank — not on photo' : undefined,
    onChange: setVal(k),
    error: !!errs[k],
    helperText: errs[k],
    disabled: mutation.isPending,
    sx: blanks[k] ? { '& .MuiOutlinedInput-root': { bgcolor: colors.surface2 } } : undefined,
    endAdornment: (
      <InputAdornment position="end">
        <Tooltip title={blanks[k] ? 'Undo blank' : 'Save as blank (not on photo)'}>
          <IconButton
            size="small"
            edge="end"
            aria-label={`${label}: ${blanks[k] ? 'undo blank' : 'save as blank'}`}
            aria-pressed={blanks[k]}
            onClick={() => toggleBlank(k)}
            disabled={mutation.isPending}
            color={blanks[k] ? 'primary' : 'default'}
          >
            <BlockIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      </InputAdornment>
    ),
  });

  /** Hidden panel rows: value + tick / ! against what was typed. */
  const rowsOf = useMemo(
    () =>
      (get: (k: Key) => unknown, extra?: (k: Key) => Partial<RevealRow>): RevealRow[] =>
        FIELDS.map(({ key, label }) => {
          const v = get(key);
          const typed = vals[key].trim();
          return {
            key,
            label,
            value: show(key, v),
            mono: key === 'batch',
            match: blanks[key] ? same(key, '', v) : typed ? same(key, typed, v) : null,
            typedText: blanks[key] ? 'Blank' : typed ? show(key, typed) : undefined,
            ...extra?.(key),
          };
        }),
    [vals, blanks],
  );

  const navBox = (
    <Box
      role="navigation"
      aria-label="Capture navigation"
      sx={{ display: 'flex', alignItems: 'center', bgcolor: '#fff', border: `1px solid ${colors.border}`, borderRadius: '8px', height: 40 }}
    >
      <Tooltip title="Previous (←)">
        <span>
          <IconButton size="small" aria-label="Previous capture" disabled={!canPrev || !!stepping} onClick={() => go('prev')}>
            {stepping === 'prev' ? <CircularProgress size={18} /> : <ChevronLeftIcon />}
          </IconButton>
        </span>
      </Tooltip>
      <JumpBox
        serial={pos?.serial ?? null}
        total={pos?.total ?? 0}
        onNeedTotal={async () => {
          try {
            const nb = await lookup();
            if (nb.index < 0 && nb.total) setPos({ serial: 0, total: nb.total });
            return nb.total || null;
          } catch (e) {
            toast.error((e as Error).message || 'Could not count the list');
            return null;
          }
        }}
        onJump={async (n) => {
          try {
            const { id: target } = await api.idAt(n, filter);
            if (target !== id) {
              if (dirty && !window.confirm('Discard the values you typed?')) return false;
              openCapture(target, false, { serial: n, total: pos?.total ?? n });
            }
            return true;
          } catch (e) {
            toast.error((e as Error).message || 'Could not open that number');
            return false;
          }
        }}
      />
      <Tooltip title="Next (→)">
        <span>
          <IconButton size="small" aria-label="Next capture" disabled={!canNext || !!stepping} onClick={() => go('next')}>
            {stepping === 'next' ? <CircularProgress size={18} /> : <ChevronRightIcon />}
          </IconButton>
        </span>
      </Tooltip>
    </Box>
  );

  /** Marked invalid → red note + undo instead of the boxes. */
  const invalidNote = (nav2?: ReactNode) =>
    doc?.invalid && (
      <Box sx={{ mt: nav2 ? 0 : 2, display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <Alert
          severity="error"
          icon={<InvalidIcon fontSize="inherit" />}
          sx={{ flex: '1 1 320px' }}
          action={
            canEdit ? (
              <Button color="inherit" size="small" disabled={busy} onClick={() => invalidMutation.mutate({ invalid: false })}>
                Undo
              </Button>
            ) : undefined
          }
        >
          <b>Invalid data</b>
          {doc.invalid.reason ? ` · ${INVALID_REASONS.find((r) => r.value === doc.invalid?.reason)?.label ?? doc.invalid.reason}` : ''}
          {doc.invalid.by ? ` · by ${doc.invalid.by}` : ''}
          {doc.invalid.at ? ` · ${formatDateTime(doc.invalid.at)}` : ''}
          <Box component="span" sx={{ display: 'block', fontSize: 13 }}>
            Not counted in edit stats or accuracy.
          </Box>
        </Alert>
        {canNext && (
          <Button
            size="small"
            variant="contained"
            disabled={!!stepping}
            endIcon={stepping === 'next' ? <CircularProgress size={14} color="inherit" /> : <ArrowForwardIcon />}
            onClick={() => void step('next', { focus: true })}
          >
            Next
          </Button>
        )}
        {nav2}
      </Box>
    );

  /** "Your reading" form (4 boxes + submit). Shown under the media, or in the full-screen photo bar (with prev/next). */
  const readingForm = (nav2?: ReactNode) =>
    doc && (
    <Box
      component="form"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        submit(false);
      }}
      noValidate
      sx={{ mt: nav2 ? 0 : 2 }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 1.5, flexWrap: 'wrap' }}>
        <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1.25, flexWrap: 'wrap' }}>
          <Typography variant="h5" component="h2">
            Your reading
          </Typography>
          {doc.approval?.source === 'typed' && !doc.approval.stale && (
            <Tooltip
              title={`Approved by ${doc.approval.by ?? '—'}${doc.approval.at ? ` · ${formatDateTime(doc.approval.at)}` : ''}`}
            >
              <Box
                component="span"
                sx={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 0.5,
                  px: 1,
                  py: 0.25,
                  borderRadius: '20px',
                  fontSize: 12,
                  fontWeight: 700,
                  bgcolor: '#ecfdf5',
                  color: '#007849',
                  border: '1px solid #a7f3d0',
                  whiteSpace: 'nowrap',
                }}
              >
                <CheckIcon sx={{ fontSize: 14 }} />
                {doc.metadataStatus && doc.grnStatus
                  ? 'Approved · matches metadata + GRN'
                  : doc.grnStatus
                    ? 'Approved · matches GRN'
                    : doc.metadataStatus
                      ? 'Approved · matches metadata'
                      : 'Approved · differs from both'}
              </Box>
            </Tooltip>
          )}
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          {/* New scans only (old captures have no result to mark). */}
          {doc.images && (
            <>
              <Tooltip title="Bad or missing photo, or not for this project — left out of stats and accuracy">
                <span>
                  <Button
                    size="small"
                    variant="outlined"
                    color="error"
                    aria-haspopup="menu"
                    onClick={(e) => setInvalidMenu(e.currentTarget)}
                    disabled={busy}
                    startIcon={invalidMutation.isPending ? <CircularProgress size={14} color="inherit" /> : <InvalidIcon />}
                    sx={{ whiteSpace: 'nowrap' }}
                  >
                    Invalid data
                  </Button>
                </span>
              </Tooltip>
              <Menu anchorEl={invalidMenu} open={!!invalidMenu} onClose={() => setInvalidMenu(null)}>
                {INVALID_REASONS.map((r) => (
                  <MenuItem key={r.value} onClick={() => markInvalid(r.value)}>
                    {r.label}
                  </MenuItem>
                ))}
                <MenuItem onClick={() => markInvalid()} sx={{ color: colors.muted }}>
                  Skip reason
                </MenuItem>
              </Menu>
            </>
          )}
          <Button
            size="small"
            variant="outlined"
            color="secondary"
            onClick={() => (setVals(EMPTY), setBlanks(NO_BLANKS), setErrs({}), setSent(false))}
            disabled={!filled || busy}
          >
            Clear
          </Button>
          <Tooltip title={`Submit (${MOD}+S)`}>
            <span>
              <Button
                size="small"
                type="submit"
                variant={canNext ? 'outlined' : 'contained'}
                disabled={busy || !filled}
                startIcon={mutation.isPending && !afterSave.current ? <CircularProgress size={14} color="inherit" /> : <CheckIcon />}
              >
                Submit values
              </Button>
            </span>
          </Tooltip>
          {canNext && (
            <Tooltip title={filled ? `Submit, then next capture (${MOD}+Enter)` : `Next capture (${MOD}+Enter)`}>
              <span>
                <Button
                  size="small"
                  variant="contained"
                  onClick={() => submit(true)}
                  disabled={busy || !!stepping}
                  endIcon={(mutation.isPending && afterSave.current) || stepping === 'next' ? <CircularProgress size={14} color="inherit" /> : <ArrowForwardIcon />}
                  sx={{ whiteSpace: 'nowrap' }}
                >
                  {filled && !sent ? 'Submit & next' : 'Next'}
                </Button>
              </span>
            </Tooltip>
          )}
        </Box>
      </Box>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', lg: 'repeat(4, minmax(0,1fr))' }, gap: 1.5 }}>
        {(() => {
          const { endAdornment, ...p } = boxProps('mrp', 'MRP');
          return (
            <TextField
              inputRef={firstRef}
              {...p}
              slotProps={{
                inputLabel: blanks.mrp ? { shrink: true } : undefined,
                input: { startAdornment: <InputAdornment position="start">₹</InputAdornment>, endAdornment },
                htmlInput: { inputMode: 'decimal', autoComplete: 'off', readOnly: blanks.mrp },
              }}
            />
          );
        })()}
        {(() => {
          const { endAdornment, ...p } = boxProps('batch', 'Batch number');
          return (
            <TextField
              {...p}
              slotProps={{
                inputLabel: blanks.batch ? { shrink: true } : undefined,
                input: { endAdornment },
                htmlInput: { style: { fontFamily: 'ui-monospace, monospace' }, autoComplete: 'off', spellCheck: false, readOnly: blanks.batch },
              }}
            />
          );
        })()}
        {(['mfd', 'exp'] as const).map((k) => {
          const { endAdornment, ...p } = boxProps(k, k === 'mfd' ? 'Manufacturing date' : 'Expiry date', true);
          return (
            <TextField
              key={k}
              {...p}
              slotProps={{ inputLabel: { shrink: true }, input: { endAdornment }, htmlInput: { readOnly: blanks[k] } }}
            />
          );
        })}
      </Box>
    </Box>
    );

  /** Full-screen photo bar: your reading + prev/next (metadata stays hidden). */
  const fullBar = doc && (
    <Box sx={{ px: { xs: 1.5, sm: 2 }, py: 1.5 }}>
      {doc.noResult ? (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <Alert severity="info">No result saved for this scan yet, so there are no values to edit.</Alert>
          {navBox}
        </Box>
      ) : doc.invalid ? (
        invalidNote(navBox)
      ) : canEdit ? (
        readingForm(navBox)
      ) : (
        <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>{navBox}</Box>
      )}
    </Box>
  );

  if (isError) {
    return (
      <Box sx={{ maxWidth: 640, mx: 'auto', mt: 4 }}>
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => refetch()}>
              Retry
            </Button>
          }
        >
          {(error as Error)?.message || 'Could not load document.'}
        </Alert>
        <Button component={RouterLink} to={backTo} startIcon={<ArrowBackIcon />} sx={{ mt: 2 }}>
          Back to list
        </Button>
      </Box>
    );
  }

  const grn = doc?.grnData;
  const grnEdited = !!grn && (grn.batchChanged || grn.mfdChanged || grn.expChanged || grn.mrpChanged);
  const grnVal = (k: Key) => (grn ? { mrp: grn.mrp, batch: grn.batch, exp: grn.exp, mfd: grn.mfd }[k] : null);
  const grnChanged = (k: Key) => !!grn && { mrp: grn.mrpChanged, batch: grn.batchChanged, exp: grn.expChanged, mfd: grn.mfdChanged }[k];
  const tagSx = { px: 1, py: 0.2, borderRadius: '20px', fontSize: 12, fontWeight: 700 } as const;

  return (
    <Box className="nq-fade-up">
      <PageBreadcrumbs items={crumbs} />
      <ShortcutsDialog open={help} onClose={() => setHelp(false)} />

      {/* Header */}
      <Box sx={{ display: 'flex', alignItems: 'flex-start', flexWrap: { xs: 'wrap', sm: 'nowrap' }, gap: { xs: 1, sm: 1.5 }, mb: 2 }}>
        <Tooltip title="Back">
          <IconButton onClick={back} aria-label="Back to list" sx={{ mt: { xs: 0, sm: 0.25 }, bgcolor: '#fff', border: `1px solid ${colors.border}` }}>
            <ArrowBackIcon />
          </IconButton>
        </Tooltip>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          {doc ? (
            <>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                <Typography variant="h3" component="h1" sx={{ fontSize: { xs: '1.2rem', sm: '1.5rem' }, lineHeight: 1.25 }}>
                  {doc.productName}
                </Typography>
                <StatusChip status={doc.status} size="medium" />
                {doc.recaptured && <RecapturedTag size="medium" />}
                {doc.invalid && <InvalidTag info={doc.invalid} size="medium" />}
              </Box>
              <Typography sx={{ fontSize: 13, color: colors.muted, mt: 0.25 }}>
                Captured {formatDateTime(doc.createdAt)}
                {/* New scans: row id = request id (old captures have none). */}
                {doc.envId && doc.envId !== doc.id && (
                  <>
                    {' · Request ID '}
                    <Box component="span" sx={{ fontFamily: 'ui-monospace, monospace', color: colors.textDark, userSelect: 'all' }}>
                      {doc.id}
                    </Box>
                  </>
                )}
                {doc.assignedTo ? ` · assigned to ${doc.assignedTo}` : ''}
              </Typography>
            </>
          ) : (
            <>
              <Skeleton width="min(320px, 70%)" height={36} />
              <Skeleton width={180} />
            </>
          )}
        </Box>
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            flexShrink: 0,
            width: { xs: '100%', sm: 'auto' },
            justifyContent: { xs: 'space-between', sm: 'flex-end' },
          }}
        >
          <Tooltip title="Keyboard shortcuts (?)">
            <IconButton
              onClick={() => setHelp(true)}
              aria-label="Keyboard shortcuts"
              sx={{ display: { xs: 'none', md: 'inline-flex' }, bgcolor: '#fff', border: `1px solid ${colors.border}` }}
            >
              <KeyboardIcon fontSize="small" />
            </IconButton>
          </Tooltip>
          {navBox}
        </Box>
      </Box>

      {/* Body */}
      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: 'minmax(0,1fr)', md: 'minmax(0,1.6fr) minmax(0,1fr)' },
          gap: { xs: 2, sm: 3 },
          alignItems: 'start',
        }}
      >
        {/* LEFT: media + your reading */}
        <Paper sx={{ p: { xs: 1.5, sm: 2 }, minWidth: 0, position: { md: 'sticky' }, top: { md: 92 } }}>
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 1.5, flexWrap: 'wrap', minHeight: 32 }}>
            <Typography variant="h5" component="h2">
              {media === 'video' ? 'Camera stream' : 'Captured photos'}
            </Typography>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, ml: 'auto' }}>
            {/* Photo zoom + full screen (ImageViewer puts its buttons here). */}
            <Box ref={setPhotoTools} sx={{ display: 'flex', alignItems: 'center', gap: 0.5, '&:empty': { display: 'none' } }} />
            {canSwitch && (
              <ToggleButtonGroup
                size="small"
                exclusive
                value={media}
                onChange={(_, v) => v && setMode(v)}
                aria-label="Show video or photos"
                sx={{
                  '& .MuiToggleButton-root': { px: 1.25, py: 0.5 },
                  '& .Mui-selected': { bgcolor: `${colors.brandSoft} !important`, color: `${colors.brandDark} !important` },
                }}
              >
                {/* Plain title tooltips: MUI Tooltip inside a ToggleButtonGroup breaks selection. */}
                <ToggleButton value="video" aria-label="Video" title="Video (V)">
                  <VideocamIcon fontSize="small" />
                </ToggleButton>
                <ToggleButton value="images" aria-label="Photos" title="Photos (V)">
                  <PhotoIcon fontSize="small" />
                </ToggleButton>
              </ToggleButtonGroup>
            )}
            </Box>
          </Box>

          {!doc ? (
            <Skeleton variant="rounded" sx={{ width: '100%', height: STAGE_H }} />
          ) : media === 'video' && frames ? (
            <StreamPlayer
              ref={player}
              frames={frames}
              alt={doc.productName}
              height={STAGE_H}
              full={full}
              onFullChange={setFull}
              fullFooter={fullBar}
            />
          ) : (
            <ImageViewer
              key={doc.id}
              src={doc.imageUrl}
              alt={doc.productName}
              images={doc.images}
              full={full}
              onFullChange={setFull}
              fullFooter={fullBar}
              toolbarTarget={photoTools}
              frameHeight={STAGE_H}
            />
          )}

          {/* Your reading */}
          {doc?.noResult ? (
            <Alert severity="info" sx={{ mt: 2 }}>
              No result saved for this scan yet, so there are no values to compare or edit.
            </Alert>
          ) : doc?.invalid ? (
            !full && invalidNote()
          ) : doc && canEdit && !full ? (
            readingForm()
          ) : null}
        </Paper>

        {/* RIGHT: hidden references + history — sticks under the header with its own scroll (wide screens).
            Wheel at its end moves the page (no trap), so the bottom is always reachable. */}
        <Box
          sx={{
            display: 'flex',
            flexDirection: 'column',
            gap: { xs: 2, sm: 3 },
            minWidth: 0,
            position: { md: 'sticky' },
            top: { md: 92 },
            maxHeight: { md: 'calc(100dvh - 108px)' },
            overflowY: { md: 'auto' },
            pr: { md: 0.75 },
            pb: { md: 0.5 },
            scrollbarWidth: 'thin',
            // Panels keep full height; the column scrolls instead of squeezing them.
            '& > *': { flexShrink: 0 },
          }}
        >
          {!doc || isLoading ? (
            <>
              <Skeleton variant="rounded" height={84} />
              <Skeleton variant="rounded" height={84} />
            </>
          ) : (
            <>
              <RevealPanel
                id="meta"
                title="Metadata"
                hint="Current values: model read, plus any SDK / dashboard edits."
                open={open.meta}
                onToggle={() => setOpen((o) => ({ ...o, meta: !o.meta }))}
                action={
                  doc.images && !doc.noResult ? (
                    <ApproveControl
                      approved={!!doc.metadataStatus}
                      approval={doc.approval}
                      canApprove={false}
                      pending={false}
                      onApprove={() => {}}
                      label="metadata"
                    />
                  ) : undefined
                }
                rows={
                  doc.noResult
                    ? []
                    : rowsOf(
                        (k) => metaVal(doc.metadata, k),
                        (k) => {
                          const model = doc.modelData ? metaVal(doc.modelData, k) : undefined;
                          return doc.modelData && !same(k, model, metaVal(doc.metadata, k)) ? { note: `Model read: ${show(k, model) || '—'}` } : {};
                        },
                      )
                }
                footer={
                  // Capture time is in the page title area → only who edited here.
                  doc.version > 1 ? (
                    <Typography sx={{ fontSize: 12, color: colors.muted, mt: 0.5 }}>Edited by {doc.updatedBy}</Typography>
                  ) : undefined
                }
              />

              {grn ? (
                <RevealPanel
                  id="grn"
                  title="GRN Data"
                  hint="Values from the client's goods receipt. Approve → they replace the metadata (empty GRN fields keep it)."
                  tag={
                    grnEdited ? (
                      <Box component="span" sx={{ ...tagSx, bgcolor: AMBER.bg, color: AMBER.value, border: `1px solid ${AMBER.border}` }}>
                        Edited
                      </Box>
                    ) : (
                      <Box component="span" sx={{ ...tagSx, bgcolor: '#ecfdf5', color: '#007849', border: '1px solid #a7f3d0' }}>
                        No changes
                      </Box>
                    )
                  }
                  open={open.grn}
                  onToggle={() => setOpen((o) => ({ ...o, grn: !o.grn }))}
                  action={
                    <ApproveControl
                      approved={!!doc.grnStatus}
                      approval={doc.approval}
                      canApprove={false}
                      pending={false}
                      onApprove={() => {}}
                      label="GRN values"
                    />
                  }
                  rows={rowsOf(grnVal, (k) => ({ changed: grnChanged(k) }))}
                />
              ) : (
                <Paper sx={{ px: 2.5, py: 2 }}>
                  <Typography variant="h5" component="h2">
                    GRN Data
                  </Typography>
                  <Typography sx={{ fontSize: 13, color: colors.muted, mt: 0.25 }}>No GRN uploaded for this capture yet.</Typography>
                </Paper>
              )}

              <HistoryPanel doc={doc} />
            </>
          )}
        </Box>
      </Box>
    </Box>
  );
}

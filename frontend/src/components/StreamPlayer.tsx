/**
 * Stream pipeline "video": the capture's frames (few, ~8) flipped at 3.5–5 frames a second, looping.
 * Plays once the first 4 frames load; the rest join while it plays (max 100 from the server). Space = play / pause.
 * Zoom 2× / 3×: hovering the video magnifies the part under the mouse (phone videos are small / far away).
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useState, type ReactNode } from 'react';
import {
  Box,
  CircularProgress,
  Dialog,
  IconButton,
  Slider,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material';
import PauseIcon from '@mui/icons-material/Pause';
import PlayIcon from '@mui/icons-material/PlayArrow';
import PrevIcon from '@mui/icons-material/SkipPrevious';
import NextIcon from '@mui/icons-material/SkipNext';
import FullIcon from '@mui/icons-material/Fullscreen';
import CloseIcon from '@mui/icons-material/Close';
import ZoomIcon from '@mui/icons-material/ZoomIn';
import { colors } from '../theme';

export const FPS_OPTIONS = [3.5, 4, 5] as const;
export const DEFAULT_FPS = 4;
const STAGE = '#0d1714';
const FPS_KEY = 'stream.fps';

const readFps = () => {
  try {
    const v = Number(localStorage.getItem(FPS_KEY));
    return (FPS_OPTIONS as readonly number[]).includes(v) ? v : DEFAULT_FPS;
  } catch {
    return DEFAULT_FPS;
  }
};
export const ZOOM_OPTIONS = [1, 2, 3] as const; // 1 = off
const ZOOM_KEY = 'stream.zoom';
const readZoom = () => {
  try {
    const v = Number(localStorage.getItem(ZOOM_KEY));
    return (ZOOM_OPTIONS as readonly number[]).includes(v) ? v : 2;
  } catch {
    return 2;
  }
};
const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export interface StreamPlayerHandle {
  toggle: () => void;
}

type St = 'wait' | 'ok' | 'bad';
/** Start playing once this many frames (from the start) have loaded; the rest join while it plays. */
const START_AFTER = 4;
/** Frames downloading at the same time. */
const LOAD_AT_ONCE = 4;

/**
 * full / onFullChange: optional controlled full screen (stays open across captures).
 * fullFooter: shown under the video in full screen (your reading + prev/next).
 */
const StreamPlayer = forwardRef<
  StreamPlayerHandle,
  { frames: string[]; alt: string; height: object; full?: boolean; onFullChange?: (v: boolean) => void; fullFooter?: ReactNode }
>(function StreamPlayer({ frames, alt, height, full: fullProp, onFullChange, fullFooter }, ref) {
  const [st, setSt] = useState<St[]>(() => frames.map(() => 'wait'));
  const [idx, setIdx] = useState(0);
  const [playing, setPlaying] = useState(() => !reducedMotion());
  const [fps, setFpsState] = useState(readFps);
  const [zoom, setZoomState] = useState(readZoom);
  const [fullOwn, setFullOwn] = useState(false);
  const full = onFullChange ? !!fullProp : fullOwn;
  const setFull = onFullChange ?? setFullOwn;

  // Frames finished in order from the start (loaded or failed) → only those play, so no jumps.
  let head = 0;
  while (head < st.length && st[head] !== 'wait') head++;
  const done = st.filter((x) => x !== 'wait').length;
  const good = st.slice(0, head).flatMap((x, i) => (x === 'ok' ? [i] : []));
  const allDone = head >= frames.length;
  const ready = allDone || head >= Math.min(START_AFTER, frames.length);
  const goodKey = good.join(',');

  // Load frames in order, LOAD_AT_ONCE at a time: first ones show fast, rest fill in behind.
  // Leaving the capture stops the queue (no wasted downloads).
  useEffect(() => {
    let live = true;
    setSt(frames.map(() => 'wait'));
    setIdx(0);
    const mark = (i: number, v: St) => live && setSt((a) => (a[i] === v ? a : a.map((x, j) => (j === i ? v : x))));
    let next = 0;
    const loading = new Set<HTMLImageElement>();
    const pump = () => {
      while (live && loading.size < LOAD_AT_ONCE && next < frames.length) {
        const i = next++;
        const img = new Image();
        const end = (v: St) => {
          loading.delete(img);
          mark(i, v);
          pump();
        };
        img.onload = () => end('ok');
        img.onerror = () => end('bad');
        loading.add(img);
        img.src = frames[i];
      }
    };
    pump();
    return () => {
      live = false;
      for (const img of loading) img.src = ''; // cancel downloads still running
    };
  }, [frames]);

  // Step to the next playable frame.
  const step = useCallback(
    (d: number) =>
      setIdx((cur) => {
        const g = goodKey ? goodKey.split(',').map(Number) : [];
        if (!g.length) return cur;
        const at = Math.max(g.indexOf(cur), 0);
        return g[(at + d + g.length) % g.length];
      }),
    [goodKey],
  );

  useEffect(() => {
    if (!playing || !ready || good.length < 2) return;
    const t = setTimeout(() => step(1), 1000 / fps);
    return () => clearTimeout(t);
  }, [playing, ready, good.length, fps, idx, step]);

  const setFps = (v: number) => {
    setFpsState(v);
    try {
      localStorage.setItem(FPS_KEY, String(v));
    } catch {
      /* private mode */
    }
  };
  const setZoom = (v: number) => {
    setZoomState(v);
    try {
      localStorage.setItem(ZOOM_KEY, String(v));
    } catch {
      /* private mode */
    }
  };
  // Magnifier: scale the frame stack around the mouse. Style set directly (no re-render on every mouse move).
  const zoomAt = (e: React.MouseEvent<HTMLElement>) => {
    const layer = e.currentTarget.querySelector<HTMLElement>('[data-zoom]');
    if (!layer) return;
    if (zoom <= 1) {
      layer.style.transform = '';
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.min(Math.max(((e.clientX - r.left) / r.width) * 100, 0), 100);
    const y = Math.min(Math.max(((e.clientY - r.top) / r.height) * 100, 0), 100);
    layer.style.transformOrigin = `${x}% ${y}%`;
    layer.style.transform = `scale(${zoom})`;
  };
  const zoomOut = (e: React.MouseEvent<HTMLElement>) => {
    const layer = e.currentTarget.querySelector<HTMLElement>('[data-zoom]');
    if (layer) layer.style.transform = '';
  };
  const toggleSx = {
    '& .MuiToggleButton-root': { color: 'rgba(255,255,255,.75)', borderColor: 'rgba(255,255,255,.2)', px: 0.9, py: 0.2, fontSize: 12, fontWeight: 600, textTransform: 'none' },
    '& .Mui-selected': { color: '#fff !important', bgcolor: 'rgba(255,255,255,.18) !important' },
  };

  useImperativeHandle(ref, () => ({ toggle: () => setPlaying((p) => !p) }), []);

  const pos = Math.max(good.indexOf(idx), 0);
  const stage = (h: object, big = false) => (
    <Box
      sx={{
        position: 'relative',
        height: h,
        borderRadius: big ? 0 : '10px',
        overflow: 'hidden',
        bgcolor: STAGE,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <Box
        onMouseMove={zoomAt}
        onMouseLeave={zoomOut}
        sx={{ flex: 1, minHeight: 0, position: 'relative', overflow: 'hidden', cursor: ready && zoom > 1 ? 'zoom-in' : undefined }}
      >
        {!ready ? (
          <Box sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'rgba(255,255,255,.75)' }}>
            <Box sx={{ textAlign: 'center' }}>
              <CircularProgress size={28} sx={{ color: colors.primaryLight }} />
              <Typography sx={{ mt: 1, fontSize: 13 }}>
                Loading video · {done} / {frames.length}
              </Typography>
            </Box>
          </Box>
        ) : !good.length && allDone ? (
          <Box sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}>
            <Typography sx={{ color: 'rgba(255,255,255,.7)', fontSize: 14 }}>Video not available — see Photos</Typography>
          </Box>
        ) : (
          // All frames stacked; only the current one shows → no reload flicker. Layer = what the magnifier scales.
          <Box data-zoom sx={{ position: 'absolute', inset: 0, transition: 'transform .12s ease-out', willChange: 'transform' }}>
          {frames.map((src, i) =>
            st[i] !== 'ok' || i >= head ? null : (
              <Box
                key={src}
                component="img"
                src={src}
                alt={i === idx ? `${alt} — frame ${pos + 1} of ${good.length}` : ''}
                aria-hidden={i !== idx}
                draggable={false}
                sx={{
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                  objectFit: 'contain',
                  visibility: i === idx ? 'visible' : 'hidden',
                }}
              />
            ),
          )}
          </Box>
        )}
        {ready && good.length > 0 && (
          <Box
            sx={{
              position: 'absolute',
              top: 12,
              left: 12,
              px: 1,
              py: 0.25,
              borderRadius: '4px',
              bgcolor: 'rgba(0,0,0,.55)',
              color: '#fff',
              fontSize: 12,
              fontWeight: 600,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            Frame {pos + 1} / {allDone ? good.length : `${good.length}…`}
          </Box>
        )}
        {!big && (
          <Tooltip title="Full screen">
            <IconButton
              aria-label="Full screen video"
              onClick={() => setFull(true)}
              sx={{ position: 'absolute', top: 6, right: 6, color: '#fff', bgcolor: 'rgba(0,0,0,.35)', '&:hover': { bgcolor: 'rgba(0,0,0,.55)' } }}
            >
              <FullIcon />
            </IconButton>
          </Tooltip>
        )}
      </Box>

      {/* controls */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: { xs: 0.5, sm: 1 },
          px: 1,
          py: 0.5,
          bgcolor: 'rgba(255,255,255,.06)',
          color: '#fff',
          '& .MuiIconButton-root': { color: '#fff' },
          '& .Mui-disabled': { color: 'rgba(255,255,255,.3) !important' },
        }}
      >
        <Tooltip title="Previous frame">
          <span>
            <IconButton size="small" aria-label="Previous frame" disabled={!ready || good.length < 2} onClick={() => (setPlaying(false), step(-1))}>
              <PrevIcon fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title={playing ? 'Pause (Space)' : 'Play (Space)'}>
          <span>
            <IconButton aria-label={playing ? 'Pause video' : 'Play video'} disabled={!ready || good.length < 2} onClick={() => setPlaying((p) => !p)}>
              {playing ? <PauseIcon /> : <PlayIcon />}
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title="Next frame">
          <span>
            <IconButton size="small" aria-label="Next frame" disabled={!ready || good.length < 2} onClick={() => (setPlaying(false), step(1))}>
              <NextIcon fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
        <Slider
          size="small"
          aria-label="Frame"
          min={0}
          max={Math.max(good.length - 1, 0)}
          step={1}
          value={pos}
          disabled={!ready || good.length < 2}
          onChange={(_, v) => {
            setPlaying(false);
            setIdx(good[v as number] ?? 0);
          }}
          sx={{ mx: 1, flex: 1, color: colors.primaryLight }}
        />
        <ToggleButtonGroup
          size="small"
          exclusive
          value={fps}
          onChange={(_, v: number | null) => v && setFps(v)}
          aria-label="Frames per second"
          sx={toggleSx}
        >
          {FPS_OPTIONS.map((f) => (
            <ToggleButton key={f} value={f} aria-label={`${f} frames per second`}>
              {f}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        <Typography sx={{ fontSize: 11.5, color: 'rgba(255,255,255,.6)', display: { xs: 'none', sm: 'block' } }}>fps</Typography>
        <Tooltip title="Magnify: hover the video to enlarge that part">
          <ZoomIcon fontSize="small" sx={{ ml: { xs: 0.5, sm: 1 }, color: 'rgba(255,255,255,.75)' }} />
        </Tooltip>
        <ToggleButtonGroup size="small" exclusive value={zoom} onChange={(_, v: number | null) => v && setZoom(v)} aria-label="Hover zoom" sx={toggleSx}>
          {ZOOM_OPTIONS.map((z) => (
            <ToggleButton key={z} value={z} aria-label={z === 1 ? 'Zoom off' : `Zoom ${z} times`}>
              {z === 1 ? 'Off' : `${z}×`}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      </Box>
    </Box>
  );

  return (
    <>
      {!full && stage(height)}
      <Dialog
        fullScreen
        open={full}
        onClose={() => setFull(false)}
        transitionDuration={onFullChange ? 0 : undefined}
        slotProps={{ paper: { 'data-viewer-full': '', sx: { bgcolor: STAGE, display: 'flex', flexDirection: 'column' } } as object }}
      >
        <Box sx={{ position: 'relative', flex: 1, minHeight: 0 }}>
          {stage({ xs: '100%' }, true)}
          <Tooltip title="Close (Esc)">
            <IconButton
              aria-label="Close full screen"
              onClick={() => setFull(false)}
              sx={{ position: 'absolute', top: 8, right: 8, color: '#fff', bgcolor: 'rgba(0,0,0,.45)', '&:hover': { bgcolor: 'rgba(0,0,0,.65)' } }}
            >
              <CloseIcon />
            </IconButton>
          </Tooltip>
        </Box>
        {fullFooter && (
          <Box sx={{ flexShrink: 0, bgcolor: '#fff', maxHeight: '45dvh', overflowY: 'auto' }}>{fullFooter}</Box>
        )}
      </Dialog>
    </>
  );
});

export default StreamPlayer;

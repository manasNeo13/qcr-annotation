/**
 * Capture page: values hidden until opened (Metadata / GRN Data), so the reader types what they see first.
 * Each row: value + tick (matches what was typed) or ! (differs). `action` sits in the header (Approve).
 */
import type { ReactNode } from 'react';
import { Box, Collapse, Paper, Tooltip, Typography } from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOffOutlined';
import CheckIcon from '@mui/icons-material/CheckCircle';
import DiffIcon from '@mui/icons-material/ErrorOutlineOutlined';
import { colors } from '../theme';

const AMBER = { bg: '#fffbeb', border: '#fcd34d', label: '#92400e', value: '#b45309' };

export interface RevealRow {
  key: string;
  label: string;
  /** Shown value ('' → —). */
  value: string;
  mono?: boolean;
  /** Typed value matches this one / differs (null = nothing typed). */
  match: boolean | null;
  typedText?: string;
  /** Amber "Changed" tag (GRN operator changed it). */
  changed?: boolean;
  /** Small grey line under the value (e.g. model's first read). */
  note?: string;
}

export default function RevealPanel({
  id,
  title,
  hint,
  tag,
  action,
  rows,
  footer,
  open,
  onToggle,
}: {
  id: string;
  title: string;
  hint: string;
  tag?: ReactNode;
  action?: ReactNode;
  rows: RevealRow[];
  footer?: ReactNode;
  open: boolean;
  onToggle: () => void;
}) {
  const bodyId = `reveal-${id}`;
  return (
    <Paper sx={{ overflow: 'hidden' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, pr: action ? 2 : 0 }}>
        <Box
          component="button"
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls={bodyId}
          sx={{
            all: 'unset',
            boxSizing: 'border-box',
            flex: 1,
            minWidth: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 1.5,
            px: 2.5,
            py: 2,
            cursor: 'pointer',
            '&:hover': { bgcolor: colors.surface2 },
            '&:focus-visible': { outline: `2px solid ${colors.primary}`, outlineOffset: -2 },
          }}
        >
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
              <Typography variant="h5" component="h2">
                {title}
              </Typography>
              {tag}
            </Box>
            <Typography sx={{ fontSize: 13, color: colors.muted, mt: 0.25 }}>{open ? hint : 'Hidden. Click to show.'}</Typography>
          </Box>
          {!open && <VisibilityOffIcon sx={{ color: colors.subtle }} fontSize="small" />}
          <ExpandMoreIcon sx={{ color: colors.muted, transition: 'transform .2s', transform: open ? 'rotate(180deg)' : 'none' }} />
        </Box>
        {action}
      </Box>
      <Collapse in={open} id={bodyId}>
        <Box sx={{ px: 2.5, pb: 2.5, display: 'grid', gap: 1 }}>
          {rows.map((r) => (
            <Box
              key={r.key}
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1,
                px: 1.5,
                py: 1.1,
                borderRadius: '8px',
                bgcolor: r.changed ? AMBER.bg : colors.surface2,
                border: `1px solid ${r.match === false || r.changed ? AMBER.border : colors.border}`,
              }}
            >
              <Typography sx={{ fontSize: 13.5, color: r.changed ? AMBER.label : colors.muted, fontWeight: 600 }}>
                {r.label}
                {r.changed && (
                  <Box component="span" sx={{ ml: 0.75, fontSize: 11, fontWeight: 700, color: AMBER.value }}>
                    ● Changed
                  </Box>
                )}
              </Typography>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
                <Box sx={{ textAlign: 'right', minWidth: 0 }}>
                  <Typography
                    sx={{
                      fontSize: 15,
                      fontWeight: 600,
                      color: r.changed ? AMBER.value : colors.textDark,
                      wordBreak: 'break-word',
                      fontFamily: r.mono ? 'ui-monospace, monospace' : undefined,
                    }}
                  >
                    {r.value || '—'}
                  </Typography>
                  {r.note && <Typography sx={{ fontSize: 11.5, color: colors.muted }}>{r.note}</Typography>}
                </Box>
                {r.match === true && (
                  <Tooltip title="Matches what you typed">
                    <CheckIcon sx={{ fontSize: 18, color: colors.primary }} />
                  </Tooltip>
                )}
                {r.match === false && (
                  <Tooltip title={`You typed ${r.typedText ?? ''}`}>
                    <DiffIcon sx={{ fontSize: 18, color: '#c77700' }} />
                  </Tooltip>
                )}
              </Box>
            </Box>
          ))}
          {footer}
        </Box>
      </Collapse>
    </Paper>
  );
}

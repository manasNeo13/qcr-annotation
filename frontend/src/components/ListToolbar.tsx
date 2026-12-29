import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Badge,
  Box,
  Button,
  Checkbox,
  FormControlLabel,
  IconButton,
  InputAdornment,
  MenuItem,
  Popover,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import SearchIcon from '@mui/icons-material/Search';
import ClearIcon from '@mui/icons-material/Close';
import TuneIcon from '@mui/icons-material/Tune';
import { api } from '../api';
import { useAccess } from '../auth/useAccess';
import type { ListState } from '../hooks/useListState';
import type { StatusFilter } from '../types';
import { REASON_FILTERS } from '../utils/invalid';
import { FILTERS } from '../utils/status';
import { colors } from '../theme';
import { NO_CLIENT, clientLabel } from '../utils/clients';
import DateRangeFilter from './DateRangeFilter';

const ALL = '';
const menuProps = { slotProps: { paper: { sx: { maxHeight: 360 } } } };
const selectSlots = { select: { MenuProps: menuProps, displayEmpty: true }, inputLabel: { shrink: true } };

interface Props {
  state: ListState;
  counts?: Record<StatusFilter, number>;
  searchPlaceholder: string;
  /** "Left to do" toggle + Filters button: SDK edited / GRN edited / GRN updated / Auto approved / Invalid data (everyone) + Client (NHQ + split team). */
  showScope?: boolean;
}

type ScopePatch = { client?: string | null };

/** Scope state. Shared by inline + popover layouts. */
function useScope(state: ListState) {
  const { filter, update } = state;
  const { data } = useQuery({ queryKey: ['filter-options'], queryFn: api.getFilterOptions, staleTime: 5 * 60_000 });

  /** Apply client change; picked date range stays. */
  const setScope = (patch: ScopePatch) => {
    update({ client: filter.client ?? null, ...patch, page: 1 });
  };

  const activeCount = filter.client ? 1 : 0;
  return { data, filter, setScope, activeCount };
}

/** Client select. inline = fixed width in toolbar row; stack = full width in popover. */
function ScopeFields({ scope, stack }: { scope: ReturnType<typeof useScope>; stack?: boolean }) {
  const { data, filter, setScope } = scope;
  // Keep current URL value selectable even before options load / if not in list.
  const withCurrent = (list: string[], cur?: string) => (cur && !list.includes(cur) ? [cur, ...list] : list);
  const w = (n: number) => (stack ? { width: '100%' } : { width: n, flexShrink: 0 });

  return (
    <TextField
      select
      size="small"
      label="Client"
      value={filter.client ?? ALL}
      onChange={(e) => setScope({ client: e.target.value })}
      sx={w(130)}
      slotProps={selectSlots}
    >
      <MenuItem value={ALL}>All clients</MenuItem>
      {withCurrent(data?.clients ?? [], filter.client === NO_CLIENT ? undefined : filter.client).map((c) => (
        <MenuItem key={c} value={c}>
          {clientLabel(c)}
        </MenuItem>
      ))}
      {(data?.noClient || filter.client === NO_CLIENT) && <MenuItem value={NO_CLIENT}>No client</MenuItem>}
    </TextField>
  );
}

const FLAGS = [
  { key: 'sdkEdited', label: 'SDK edited' },
  { key: 'grnEdited', label: 'GRN edited' },
  { key: 'grnUpdated', label: 'GRN updated' },
  { key: 'autoApproved', label: 'Auto approved' },
  { key: 'invalid', label: 'Invalid data' },
] as const;

/** One "Filters" button → popover: client select (if allowed) + tick boxes (lists only). */
function FiltersButton({ state, client, flags }: { state: ListState; client: boolean; flags: boolean }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const scope = useScope(state);
  const { filter, update } = state;
  const activeCount = (client ? scope.activeCount : 0) + (flags ? FLAGS.filter((f) => filter[f.key]).length : 0);
  const clear = () =>
    update({
      ...(client ? { client: null } : {}),
      ...(flags ? { grnEdited: null, sdkEdited: null, grnUpdated: null, autoApproved: null, invalid: null, reason: null } : {}),
      page: 1,
    });
  return (
    <>
      <Badge badgeContent={activeCount} color="primary" overlap="rectangular" sx={{ flexShrink: 0 }}>
        <Button
          variant="outlined"
          color={activeCount ? 'primary' : 'secondary'}
          startIcon={<TuneIcon />}
          onClick={(e) => setAnchor(e.currentTarget)}
          aria-haspopup="dialog"
          sx={{ height: 40, bgcolor: activeCount ? colors.brandSoft : '#fff', whiteSpace: 'nowrap' }}
        >
          Filters
        </Button>
      </Badge>
      <Popover
        open={!!anchor}
        anchorEl={anchor}
        onClose={() => setAnchor(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        slotProps={{ paper: { sx: { mt: 1, p: 2, width: 300, maxWidth: 'calc(100vw - 24px)', borderRadius: '12px' } } }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', mb: 1.5 }}>
          <Typography sx={{ fontWeight: 700, flex: 1 }}>Filters</Typography>
          {activeCount > 0 && (
            <Button size="small" onClick={clear}>
              Clear
            </Button>
          )}
        </Box>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 0.5 }}>
          {client && <ScopeFields scope={scope} stack />}
          {flags && (
            <Box sx={{ display: 'flex', flexDirection: 'column' }}>
              {FLAGS.map((f) => (
                <FormControlLabel
                  key={f.key}
                  label={f.label}
                  control={
                    <Checkbox
                      size="small"
                      checked={!!filter[f.key]}
                      onChange={(e) => update({ [f.key]: e.target.checked ? '1' : null, ...(f.key === 'invalid' ? { reason: null } : {}), page: 1 })}
                    />
                  }
                />
              ))}
              {filter.invalid && (
                <TextField
                  select
                  size="small"
                  label="Reason"
                  value={filter.reason ?? ALL}
                  onChange={(e) => update({ reason: e.target.value, page: 1 })}
                  sx={{ mt: 1.5 }}
                  slotProps={selectSlots}
                >
                  <MenuItem value={ALL}>All reasons</MenuItem>
                  {REASON_FILTERS.map((r) => (
                    <MenuItem key={r.value} value={r.value}>
                      {r.label}
                    </MenuItem>
                  ))}
                </TextField>
              )}
            </Box>
          )}
        </Box>
      </Popover>
    </>
  );
}

/** Client filter (Stats / Accuracy pages) — NHQ + split team members (they see every client); nothing for everyone else. */
export function ScopeFilters({ state }: { state: ListState }) {
  const { me } = useAccess();
  if (!me?.superAdmin && !me?.splitTeam) return null;
  return <ScopeFiltersInner state={state} />;
}

function ScopeFiltersInner({ state }: { state: ListState }) {
  const scope = useScope(state);
  return (
    <>
      {/* Wide screens: inline in the row. */}
      <Box sx={{ display: { xs: 'none', xl: 'flex' }, gap: 1, flexShrink: 0 }}>
        <ScopeFields scope={scope} />
      </Box>
      {/* Otherwise: compact button. */}
      <Box sx={{ display: { xs: 'flex', xl: 'none' }, flexShrink: 0 }}>
        <FiltersButton state={state} client flags={false} />
      </Box>
    </>
  );
}

/**
 * Single-row toolbar: date · search · (filters) · status.
 * ≥ lg: one row. Smaller: status drops to its own scrollable line.
 */
export default function ListToolbar({ state, counts, searchPlaceholder, showScope = false }: Props) {
  const { filter, latest, search, setSearch, update, setRange } = state;
  const status = filter.status ?? 'all';
  const todoOn = !!filter.todo;
  const { me } = useAccess();
  const scopeOn = showScope && !!(me?.superAdmin || me?.splitTeam);

  return (
    <Box
      sx={{
        p: { xs: 1.5, sm: 2 },
        borderBottom: `1px solid ${colors.border}`,
        display: 'flex',
        flexWrap: { xs: 'wrap', lg: 'nowrap' },
        alignItems: 'center',
        gap: 1,
      }}
    >
      <Box sx={{ display: 'flex', gap: 1, flex: '1 1 auto', minWidth: 0, width: { xs: '100%', lg: 'auto' } }}>
        <DateRangeFilter from={filter.from} to={filter.to} latest={latest} scope={state.scope} onChange={setRange} />
        <TextField
          size="small"
          placeholder={searchPlaceholder}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          sx={{ flex: 1, minWidth: 120, maxWidth: scopeOn ? undefined : { lg: 460 } }}
          slotProps={{
            htmlInput: { 'aria-label': 'Search' },
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <SearchIcon fontSize="small" />
                </InputAdornment>
              ),
              endAdornment: search ? (
                <InputAdornment position="end">
                  <IconButton size="small" aria-label="Clear search" onClick={() => setSearch('')}>
                    <ClearIcon fontSize="small" />
                  </IconButton>
                </InputAdornment>
              ) : null,
            },
          }}
        />
        {showScope && <FiltersButton state={state} client={scopeOn} flags />}
      </Box>
      <Box
        className="scrollbar-hide"
        sx={{
          overflowX: 'auto',
          flexShrink: 0,
          mx: { xs: -1.5, sm: 0 },
          ml: { xs: -1.5, sm: 0, lg: 'auto' },
          px: { xs: 1.5, sm: 0 },
          maxWidth: { xs: 'calc(100% + 24px)', sm: '100%' },
          display: 'flex',
          alignItems: 'center',
          gap: 1,
        }}
      >
        {showScope && (
          <Button
            size="small"
            onClick={() => update({ todo: todoOn ? null : '1', page: 1 })}
            aria-pressed={todoOn}
            title="Captures not finished yet"
            sx={{
              px: 1.5,
              py: 0.6,
              minHeight: 0,
              minWidth: 0,
              borderRadius: '20px',
              fontSize: 13,
              fontWeight: 700,
              whiteSpace: 'nowrap',
              flexShrink: 0,
              color: todoOn ? '#fff' : colors.brandDark,
              bgcolor: todoOn ? colors.primary : colors.brandSoft,
              border: `1.5px solid ${todoOn ? colors.primary : colors.brand100}`,
              boxShadow: todoOn ? '0 2px 8px rgba(0,172,105,.25)' : 'none',
              '&:hover': {
                bgcolor: todoOn ? colors.brandDark : '#d1fae5',
                border: `1.5px solid ${colors.primary}`,
              },
              transition: 'all .18s',
            }}
          >
            Left to do
          </Button>
        )}
        <ToggleButtonGroup
          size="small"
          exclusive
          value={status}
          onChange={(_, v: StatusFilter | null) => v && update({ status: v, page: 1 })}
          aria-label="Filter by status"
          sx={{ flexWrap: 'nowrap' }}
        >
          {FILTERS.map((f) => (
            <ToggleButton key={f.value} value={f.value} sx={{ px: { xs: 1.25, xl: 1.5 }, whiteSpace: 'nowrap' }}>
              {f.label}
              <Box
                component="span"
                sx={{
                  fontSize: 11,
                  fontWeight: 700,
                  px: 0.75,
                  borderRadius: '5px',
                  bgcolor: status === f.value ? '#fff' : colors.background,
                  minWidth: 22,
                  textAlign: 'center',
                }}
              >
                {counts?.[f.value] ?? '–'}
              </Box>
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      </Box>
    </Box>
  );
}

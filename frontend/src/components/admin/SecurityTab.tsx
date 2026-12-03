import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  FormControlLabel,
  IconButton,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import LockOpenIcon from '@mui/icons-material/LockOpenOutlined';
import LockIcon from '@mui/icons-material/LockOutlined';
import { adminApi } from '../../api/admin';
import { colors } from '../../theme';
import { ADMIN_KEYS } from './keys';

function formatDate(iso?: string) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
}

/** Validate IP or CIDR client-side before sending. */
function validateIp(value: string): string | null {
  if (!value.trim()) return 'Enter an IP address or CIDR range';
  // Simple sanity check — backend validates authoritatively.
  const ipv4 = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/;
  const ipv6 = /^[0-9a-fA-F:]+(\/(1[01]\d|12[0-8]|\d{1,2}))?$/;
  if (!ipv4.test(value) && !ipv6.test(value)) {
    return `"${value}" doesn't look like a valid IP or CIDR range`;
  }
  return null;
}

export default function SecurityTab() {
  const qc = useQueryClient();

  const { data, isLoading, error } = useQuery({
    queryKey: ADMIN_KEYS.security,
    queryFn: adminApi.security.getConfig,
  });

  const toggleMutation = useMutation({
    mutationFn: (enabled: boolean) => adminApi.security.setEnabled(enabled),
    onSuccess: () => qc.invalidateQueries({ queryKey: ADMIN_KEYS.security }),
  });

  const addMutation = useMutation({
    mutationFn: ({ value, label }: { value: string; label: string }) =>
      adminApi.security.addEntry(value, label),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ADMIN_KEYS.security });
      setIpValue('');
      setLabelValue('');
      setValidationError(null);
    },
    onError: (e: Error) => setValidationError(e.message),
  });

  const removeMutation = useMutation({
    mutationFn: (id: string) => adminApi.security.removeEntry(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ADMIN_KEYS.security }),
  });

  const [ipValue, setIpValue] = useState('');
  const [labelValue, setLabelValue] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleAdd = () => {
    const err = validateIp(ipValue.trim());
    if (err) { setValidationError(err); return; }
    setValidationError(null);
    addMutation.mutate({ value: ipValue.trim(), label: labelValue.trim() });
  };

  if (isLoading) return <Box sx={{ p: 4, display: 'flex', justifyContent: 'center' }}><CircularProgress /></Box>;
  if (error) return <Box sx={{ p: 3 }}><Alert severity="error">Failed to load security config</Alert></Box>;

  const { enabled, entries = [] } = data ?? { enabled: false, entries: [] };

  return (
    <Box sx={{ p: { xs: 2, sm: 3 } }}>
      {/* ── Allowlist toggle ── */}
      <Stack direction="row" spacing={2} alignItems="center" sx={{ mb: 2 }}>
        {enabled
          ? <LockIcon sx={{ color: colors.brandDark }} />
          : <LockOpenIcon sx={{ color: colors.subtle }} />}
        <Box>
          <FormControlLabel
            control={
              <Switch
                checked={enabled}
                onChange={(_, v) => toggleMutation.mutate(v)}
                disabled={toggleMutation.isPending}
                color="primary"
              />
            }
            label={
              <Typography fontWeight={700}>
                {enabled ? 'Allowlist active — only listed IPs can access the API' : 'Open access — all IPs allowed'}
              </Typography>
            }
          />
          <Typography variant="body2" color={colors.subtle} sx={{ ml: 0.5 }}>
            Localhost is always allowed regardless of this setting.
          </Typography>
        </Box>
      </Stack>

      {/* ── Warning: enabled with no entries ── */}
      {enabled && entries.length === 0 && (
        <Alert severity="warning" sx={{ mb: 3 }}>
          Allowlist is active but empty — <strong>all IPs are currently blocked</strong> (except localhost).
          Add at least one IP or CIDR range below, or turn off the allowlist.
        </Alert>
      )}

      {/* ── Add entry form ── */}
      <Box
        component="form"
        onSubmit={(e) => { e.preventDefault(); handleAdd(); }}
        sx={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 1.5,
          alignItems: 'flex-start',
          mb: 3,
          p: 2,
          borderRadius: 2,
          bgcolor: colors.surface2,
          border: `1px solid ${colors.border}`,
        }}
      >
        <TextField
          size="small"
          label="IP address or CIDR range"
          placeholder="e.g. 203.0.113.5 or 10.0.0.0/8"
          value={ipValue}
          onChange={(e) => { setIpValue(e.target.value); setValidationError(null); }}
          error={!!validationError}
          helperText={validationError ?? ' '}
          sx={{ minWidth: 220, flex: '1 1 220px' }}
        />
        <TextField
          size="small"
          label="Label (optional)"
          placeholder="e.g. Office, VPN"
          value={labelValue}
          onChange={(e) => setLabelValue(e.target.value)}
          helperText=" "
          sx={{ minWidth: 160, flex: '1 1 160px' }}
        />
        <Button
          type="submit"
          variant="contained"
          disabled={addMutation.isPending || !ipValue.trim()}
          sx={{ mt: 0.25 }}
        >
          {addMutation.isPending ? 'Adding…' : 'Add IP'}
        </Button>
      </Box>

      {/* ── Entries table ── */}
      {entries.length === 0 ? (
        <Typography color={colors.subtle} sx={{ px: 1 }}>No entries yet.</Typography>
      ) : (
        <Box sx={{ overflowX: 'auto' }}>
          <Table size="small">
            <TableHead>
              <TableRow sx={{ '& th': { fontWeight: 700, color: colors.subtle, fontSize: '0.78rem' } }}>
                <TableCell>IP / CIDR</TableCell>
                <TableCell>Label</TableCell>
                <TableCell>Added</TableCell>
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {entries.map((e) => (
                <TableRow key={e.id} hover>
                  <TableCell sx={{ fontFamily: 'monospace', fontWeight: 600 }}>{e.value}</TableCell>
                  <TableCell>{e.label || <span style={{ color: colors.subtle }}>—</span>}</TableCell>
                  <TableCell sx={{ color: colors.subtle, whiteSpace: 'nowrap' }}>{formatDate(e.createdAt)}</TableCell>
                  <TableCell align="right" sx={{ py: 0 }}>
                    <Tooltip title="Remove">
                      <IconButton
                        size="small"
                        onClick={() => removeMutation.mutate(e.id)}
                        disabled={removeMutation.isPending}
                        sx={{ color: colors.subtle, '&:hover': { color: 'error.main' } }}
                      >
                        <DeleteOutlineIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      )}
    </Box>
  );
}

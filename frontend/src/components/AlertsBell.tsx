import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Badge,
  Box,
  Button,
  CircularProgress,
  Divider,
  IconButton,
  Popover,
  Tooltip,
  Typography,
} from '@mui/material';
import NotificationsIcon from '@mui/icons-material/NotificationsOutlined';
import NotificationsActiveIcon from '@mui/icons-material/NotificationsActive';
import CloseIcon from '@mui/icons-material/CloseOutlined';
import { api } from '../api';
import type { ConfidenceAlert } from '../types';
import { colors } from '../theme';

const FIELD_LABEL: Record<string, string> = {
  mrp: 'MRP',
  batch: 'Batch',
  mfd: 'Mfg. Date',
  exp: 'Exp. Date',
};

function AlertRow({ alert, onDismiss, onView }: { alert: ConfidenceAlert; onDismiss: () => void; onView: () => void }) {
  const fields = alert.fields.map((f) => FIELD_LABEL[f] ?? f).join(', ');
  const time = new Date(alert.createdAt).toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
  });

  return (
    <Box sx={{ px: 2, py: 1.5, '&:not(:last-child)': { borderBottom: `1px solid ${colors.border}` } }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 1 }}>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography sx={{ fontSize: 12.5, fontWeight: 700, color: colors.textDark, lineHeight: 1.3, mb: 0.3 }}>
            {alert.clientName || 'Unknown client'}
          </Typography>
          <Typography sx={{ fontSize: 11.5, color: colors.muted, lineHeight: 1.4 }}>
            ID: <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{alert.requestId || alert.envId}</span>
          </Typography>
          <Typography sx={{ fontSize: 11.5, color: colors.muted, lineHeight: 1.4 }}>
            Field{alert.fields.length > 1 ? 's' : ''}: <span style={{ fontWeight: 600, color: '#d97706' }}>{fields}</span>
          </Typography>
          <Typography sx={{ fontSize: 11, color: colors.muted, mt: 0.3 }}>{time}</Typography>
        </Box>
        <IconButton
          size="small"
          onClick={onDismiss}
          aria-label="Dismiss alert"
          sx={{ color: colors.muted, flexShrink: 0, mt: -0.5 }}
        >
          <CloseIcon sx={{ fontSize: 14 }} />
        </IconButton>
      </Box>
      <Button
        size="small"
        onClick={onView}
        sx={{
          mt: 0.75,
          px: 1.25,
          py: 0.3,
          minHeight: 0,
          fontSize: 12,
          fontWeight: 700,
          color: colors.brandDark,
          bgcolor: colors.brandSoft,
          borderRadius: '12px',
          '&:hover': { bgcolor: '#d1fae5' },
        }}
      >
        View
      </Button>
    </Box>
  );
}

export default function AlertsBell() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const navigate = useNavigate();
  const qc = useQueryClient();

  const { data, isLoading } = useQuery({
    queryKey: ['alerts'],
    queryFn: () => api.getAlerts(1, 20),
    staleTime: 30_000,
    refetchInterval: 120_000, // 2 min fallback when live is offline
  });

  const dismiss = useMutation({
    mutationFn: (id: string) => api.dismissAlert(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['alerts'] }),
  });

  const count = data?.total ?? 0;
  const open = !!anchor;

  const handleView = (alert: ConfidenceAlert) => {
    setAnchor(null);
    navigate(`/documents/${encodeURIComponent(alert.envId)}`);
  };

  return (
    <>
      <Tooltip title={count > 0 ? `${count} confidence alert${count === 1 ? '' : 's'}` : 'No alerts'}>
        <IconButton
          onClick={(e) => setAnchor(e.currentTarget)}
          aria-label="Confidence alerts"
          aria-haspopup="true"
          size="small"
          sx={{
            color: count > 0 ? colors.brandDark : colors.muted,
            '&:hover': { bgcolor: colors.background },
          }}
        >
          <Badge
            badgeContent={count}
            max={99}
            color="error"
            sx={{ '& .MuiBadge-badge': { fontSize: 10, minWidth: 16, height: 16, px: 0.5 } }}
          >
            {count > 0 ? (
              <NotificationsActiveIcon sx={{ fontSize: 22 }} />
            ) : (
              <NotificationsIcon sx={{ fontSize: 22 }} />
            )}
          </Badge>
        </IconButton>
      </Tooltip>

      <Popover
        open={open}
        anchorEl={anchor}
        onClose={() => setAnchor(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{
          paper: {
            sx: {
              mt: 1,
              width: 340,
              maxHeight: 480,
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
              boxShadow: '0 4px 24px rgba(0,0,0,.12)',
            },
          },
        }}
      >
        {/* Header */}
        <Box sx={{ px: 2, py: 1.25, display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: `1px solid ${colors.border}`, flexShrink: 0 }}>
          <Typography sx={{ fontWeight: 700, fontSize: 14, color: colors.textDark }}>
            Confidence Alerts
            {count > 0 && (
              <Box component="span" sx={{ ml: 1, px: 1, py: 0.2, bgcolor: '#fef3c7', color: '#d97706', borderRadius: '10px', fontSize: 12, fontWeight: 700 }}>
                {count}
              </Box>
            )}
          </Typography>
          <IconButton size="small" onClick={() => setAnchor(null)} sx={{ color: colors.muted }}>
            <CloseIcon sx={{ fontSize: 16 }} />
          </IconButton>
        </Box>

        {/* Body */}
        <Box sx={{ flex: 1, overflowY: 'auto' }}>
          {isLoading && (
            <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}>
              <CircularProgress size={24} sx={{ color: colors.primary }} />
            </Box>
          )}
          {!isLoading && !data?.items.length && (
            <Box sx={{ px: 2, py: 3, textAlign: 'center' }}>
              <NotificationsIcon sx={{ fontSize: 36, color: colors.muted, mb: 1, opacity: 0.5 }} />
              <Typography sx={{ fontSize: 13, color: colors.muted }}>No alerts — all AI predictions accepted.</Typography>
            </Box>
          )}
          {!isLoading && data?.items.map((alert, i) => (
            <AlertRow
              key={alert.id}
              alert={alert}
              onDismiss={() => dismiss.mutate(alert.id)}
              onView={() => handleView(alert)}
            />
          ))}
        </Box>

        {/* Footer — only shown when there are more alerts than the page shows */}
        {!isLoading && (data?.total ?? 0) > (data?.items.length ?? 0) && (
          <>
            <Divider />
            <Box sx={{ px: 2, py: 1, flexShrink: 0, textAlign: 'center' }}>
              <Typography sx={{ fontSize: 12, color: colors.muted }}>
                Showing {data?.items.length} of {data?.total} alerts
              </Typography>
            </Box>
          </>
        )}
      </Popover>
    </>
  );
}

import { Box, Tooltip } from '@mui/material';
import type { InvalidInfo } from '../types';
import { INVALID_REASONS } from '../utils/invalid';

/** Small red flag: a person marked this capture as invalid data (not counted in stats / accuracy). */
export default function InvalidTag({ info, size = 'small' }: { info: InvalidInfo; size?: 'small' | 'medium' }) {
  const why = INVALID_REASONS.find((r) => r.value === info.reason)?.label;
  return (
    <Tooltip title={`Invalid data${why ? ` — ${why}` : ''}${info.by ? ` · by ${info.by}` : ''}. Not counted in stats or accuracy.`}>
      <Box
        component="span"
        sx={{
          display: 'inline-block',
          px: 0.75,
          py: 0.1,
          borderRadius: '5px',
          fontSize: size === 'medium' ? 12 : 11,
          fontWeight: 700,
          bgcolor: '#fef2f2',
          color: '#b91c1c',
          border: '1px solid #fecaca',
          lineHeight: 1.6,
          whiteSpace: 'nowrap',
          verticalAlign: 'middle',
        }}
      >
        Invalid
      </Box>
    </Tooltip>
  );
}

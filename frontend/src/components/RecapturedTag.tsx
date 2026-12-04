import { Box, Tooltip } from '@mui/material';

/** Small flag: the shown scan is a retake (several scans share this request id). */
export default function RecapturedTag({ size = 'small' }: { size?: 'small' | 'medium' }) {
  return (
    <Tooltip title="Recaptured — showing the latest retake of this request">
      <Box
        component="span"
        sx={{
          display: 'inline-block',
          px: 0.75,
          py: 0.1,
          borderRadius: '5px',
          fontSize: size === 'medium' ? 12 : 11,
          fontWeight: 700,
          bgcolor: '#fff7ed',
          color: '#c2410c',
          border: '1px solid #fed7aa',
          lineHeight: 1.6,
          whiteSpace: 'nowrap',
          verticalAlign: 'middle',
        }}
      >
        Recaptured
      </Box>
    </Tooltip>
  );
}

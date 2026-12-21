import type { InvalidReason } from '../types';

/** "Image invalid" reasons (same keys as backend lib/validation.js). Picking one is optional. */
export const INVALID_REASONS: { value: InvalidReason; label: string }[] = [
  { value: 'bad_photo', label: 'Bad photo' },
  { value: 'blurred', label: 'Blurred' },
  { value: 'low_light', label: 'Low light' },
];

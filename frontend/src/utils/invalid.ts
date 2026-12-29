import type { InvalidReason } from '../types';

/** "Invalid data" reasons (same keys as backend lib/validation.js). Picking one is optional. */
export const INVALID_REASONS: { value: InvalidReason; label: string }[] = [
  { value: 'bad_photo', label: 'Bad photo' },
  { value: 'blurred', label: 'Blurred' },
  { value: 'low_light', label: 'Low light' },
  { value: 'no_media', label: 'No image/video present' },
];

/** Filters → Invalid data → Reason choices ('none' = marked without a reason). */
export const REASON_FILTERS: { value: InvalidReason | 'none'; label: string }[] = [...INVALID_REASONS, { value: 'none', label: 'No reason given' }];

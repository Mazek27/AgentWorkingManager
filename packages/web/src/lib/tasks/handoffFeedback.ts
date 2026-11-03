import type { HandoffFeedbackReason } from '@awm/shared';

/** Labels of the reasons offered with a thumbs down on a handoff (CONTRACT "Handoff feedback"). */
export const HANDOFF_REASON_LABELS: Record<HandoffFeedbackReason, string> = {
  unclear: 'Unclear handoff',
  missing_files: 'Missing files',
  too_long: 'Too long',
  other: 'Other',
};

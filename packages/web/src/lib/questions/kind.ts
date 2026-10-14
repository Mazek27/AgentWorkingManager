import type { Question, QuestionKind } from '@awm/shared';
import type { BadgeTone } from '@/lib/common/tones';

export const QUESTION_KIND_LABELS: Record<QuestionKind, string> = {
  decision: 'Decision',
  approval: 'Approval',
  blocker: 'Blocker',
  info: 'Info',
};

export const QUESTION_KIND_TONES: Record<QuestionKind, BadgeTone> = {
  decision: 'purple',
  approval: 'amber',
  blocker: 'red',
  info: 'neutral',
};

/** The kind to show: the stored one, else `decision` for a question with options (older rows), else none. */
export function questionKind(q: Pick<Question, 'kind' | 'options'>): QuestionKind | null {
  return q.kind ?? (q.options?.length ? 'decision' : null);
}

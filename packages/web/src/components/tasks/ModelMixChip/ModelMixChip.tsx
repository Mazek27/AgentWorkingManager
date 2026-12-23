import { type Status, SUBTASK_MODELS, type SubtaskModel } from '@awm/shared';
import { ModelMeter } from '@/components/common/BadgeIcons';
import { ModelChip } from '@/components/common/ModelChip';
import { Badge } from '@/components/ui/Badge';
import { cn } from '@/lib/utils';

/** Subtask counts per model (`none` = subtasks without a model), as the server sends them. */
export type ModelMixCounts = Record<SubtaskModel, number> & { none: number };

const SEGMENT_CLASSES: Record<SubtaskModel, string> = {
  fable: 'bg-fable-chip text-fable-text',
  opus: 'bg-opus-chip text-opus-text',
  sonnet: 'bg-sonnet-chip text-sonnet-text',
  haiku: 'bg-haiku-chip text-haiku-text',
};

/** `2 opus · 3 sonnet · 1 haiku · 1 subtask without a model` (only parts above zero). */
export function modelMixTip(models: ModelMixCounts): string {
  const parts: string[] = SUBTASK_MODELS.filter((m) => models[m] > 0).map((m) => `${models[m]} ${m}`);
  if (models.none > 0) parts.push(`${models.none} ${models.none === 1 ? 'subtask' : 'subtasks'} without a model`);
  return parts.join(' · ');
}

/**
 * Model mix of a task's subtasks: one pill, a tinted segment (meter + count) per model with subtasks (`SUBTASK_MODELS`
 * order) and a muted `+N` for subtasks without a model. One model and no unmodelled subtask falls back to
 * `<ModelChip>` (`sonnet ×4`). Nothing for done tasks, missing counts or no subtask with a model.
 */
export function ModelMixChip({ models, status }: { models: ModelMixCounts | undefined; status: Status }) {
  if (!models || status === 'done') return null;
  const present = SUBTASK_MODELS.filter((m) => models[m] > 0);
  if (present.length === 0) return null;
  const tip = modelMixTip(models);
  if (present.length === 1 && models.none === 0) {
    const m = present[0]!;
    return <ModelChip model={m} count={models[m]} tip={tip} aria-label={tip} />;
  }
  return (
    <Badge mono ring tone="neutral" tip={tip} aria-label={tip} className="gap-0 overflow-hidden p-0">
      {present.map((m) => (
        <span key={m} className={cn('inline-flex items-center gap-1 px-1.5 py-px', SEGMENT_CLASSES[m])}>
          <ModelMeter model={m} />
          {models[m]}
        </span>
      ))}
      {models.none > 0 && <span className="px-1.5 py-px text-muted">{`+${models.none}`}</span>}
    </Badge>
  );
}

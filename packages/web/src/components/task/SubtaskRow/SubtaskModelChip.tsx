import type { SubtaskModel } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';

/** Model planned for a subtask (`opus` / `sonnet` / `haiku`): a mono chip; nothing without a model. */
export function SubtaskModelChip({ model }: { model: SubtaskModel | null | undefined }) {
  // `!model`: list items of a server from before the model field omit it.
  if (!model) return null;
  return (
    <Badge mono tip={`Planned model: ${model}`} aria-label={`Model: ${model}`} className="shrink-0">
      {model}
    </Badge>
  );
}

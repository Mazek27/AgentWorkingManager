import type { SubtaskModel } from '@awm/shared';
import { ModelChip } from '@/components/common/ModelChip';

/** Model planned for a subtask (`opus` / `sonnet` / `haiku`): the shared model chip with tier meter; nothing without a model. */
export function SubtaskModelChip({ model }: { model: SubtaskModel | null | undefined }) {
  // `!model`: list items of a server from before the model field omit it.
  if (!model) return null;
  return (
    <ModelChip model={model} tip={`Planned model: ${model}`} aria-label={`Model: ${model}`} className="shrink-0" />
  );
}

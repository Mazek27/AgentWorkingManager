import { ModelChip } from '@/components/common/ModelChip';
import { modelMix } from '@/lib/tasks/modelMix';

/** Property-card value of the Models row: one `opus ×2` chip per model tier used by the subtasks; nothing when none has a known model. */
export function ModelsValue({ subtasks }: { subtasks: readonly { model?: string | null }[] }) {
  const mix = modelMix(subtasks);
  if (mix.length === 0) return null;
  return (
    <span className="flex flex-wrap justify-end gap-1" data-testid="task-models">
      {mix.map(({ model, count }) => (
        <ModelChip key={model} model={model} count={count} />
      ))}
    </span>
  );
}

import { SUBTASK_MODELS, type SubtaskModel } from '@awm/shared';
import { modelTier } from '@/lib/tasks/models';

export interface ModelCount {
  model: SubtaskModel;
  count: number;
}

/** Subtask count per model tier, in `SUBTASK_MODELS` order; unknown / empty models are skipped, zero counts omitted. */
export function modelMix(subtasks: readonly { model?: string | null }[]): ModelCount[] {
  const counts = new Map<SubtaskModel, number>();
  for (const s of subtasks) {
    const tier = modelTier(s.model);
    if (tier) counts.set(tier, (counts.get(tier) ?? 0) + 1);
  }
  return SUBTASK_MODELS.flatMap((model) => {
    const count = counts.get(model) ?? 0;
    return count > 0 ? [{ model, count }] : [];
  });
}

import { SUBTASK_MODELS, type SubtaskModel } from '@awm/shared';

/** True when `v` is one of the subtask model tiers (`opus` / `sonnet` / `haiku`). */
export function isSubtaskModel(v: unknown): v is SubtaskModel {
  return typeof v === 'string' && (SUBTASK_MODELS as readonly string[]).includes(v);
}

/** Tier of a full model id (`claude-sonnet-4-5` -> `sonnet`), case-insensitive; null for an unknown / empty id. */
export function modelTier(modelId: string | null | undefined): SubtaskModel | null {
  if (!modelId) return null;
  const id = modelId.toLowerCase();
  return SUBTASK_MODELS.find((m) => id.includes(m)) ?? null;
}

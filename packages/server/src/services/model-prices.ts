import { DEFAULT_MODEL_PRICES, type ModelPrices, ModelPricesSchema } from '@awm/shared';

export interface EffectiveModelPrices {
  prices: Readonly<ModelPrices>;
  /** `env` when `AWM_MODEL_PRICES` was set and valid. */
  source: 'default' | 'env';
}

/** Defaults merged with `AWM_MODEL_PRICES` (JSON, keys = model-id prefixes); invalid JSON / schema -> one warning, defaults. */
export function parseModelPrices(
  raw: string | undefined,
  warn: (msg: string) => void = (m) => console.warn(m),
): EffectiveModelPrices {
  const defaults: EffectiveModelPrices = { prices: DEFAULT_MODEL_PRICES, source: 'default' };
  if (!raw || !raw.trim()) return defaults;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    warn(`AWM_MODEL_PRICES ignored: invalid JSON (${(e as Error).message})`);
    return defaults;
  }
  const parsed = ModelPricesSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    warn(`AWM_MODEL_PRICES ignored: ${issue?.message ?? 'invalid'} at ${issue?.path.join('.') ?? ''}`);
    return defaults;
  }
  const merged: ModelPrices = { ...DEFAULT_MODEL_PRICES };
  for (const [k, v] of Object.entries(parsed.data)) merged[k.trim().toLowerCase()] = v;
  return { prices: merged, source: 'env' };
}

let cached: EffectiveModelPrices | null = null;

/** The process-wide table, parsed once from `process.env.AWM_MODEL_PRICES`. */
export function getModelPrices(): EffectiveModelPrices {
  return (cached ??= parseModelPrices(process.env.AWM_MODEL_PRICES));
}

/** Tests: replace (or with null reset) the cached table. */
export function setModelPricesForTest(v: EffectiveModelPrices | null): void {
  cached = v;
}

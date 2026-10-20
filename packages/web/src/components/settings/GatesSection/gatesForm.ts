import {
  DEFAULT_REVIEW_GATE,
  GATE_LIMITS,
  GATE_STEPS,
  type GateMode,
  type GateStep,
  type ProjectGates,
  type ReviewFocus,
  type ReviewModel,
  type ReviewSeverityLevel,
} from '@awm/shared';

/** The Gates form as typed: numbers and glob lists stay text until they are parsed for the PATCH. */
export type GatesFormState = {
  enabled: boolean;
  mode: GateMode;
  steps: GateStep[];
  baseBranch: string;
  maxLines: string;
  maxFiles: string;
  ignorePaths: string;
  protectedPaths: string;
  testPathPatterns: string;
  requireTestChange: boolean;
  buildCommand: string;
  testCommand: string;
  commandTimeoutSec: string;
  /** The second-model review group (`gates.review`; absent = DEFAULT_REVIEW_GATE). `reviewModel` '' = by diff size. */
  reviewEnabled: boolean;
  reviewFocus: ReviewFocus;
  reviewModel: ReviewModel | '';
  reviewMaxSeverity: ReviewSeverityLevel;
  reviewSteps: GateStep[];
};

export type GatesFormProblems = Partial<Record<keyof GatesFormState, string>>;

const lines = (globs: readonly string[]) => globs.join('\n');

export function gatesToForm(g: ProjectGates): GatesFormState {
  const r = g.review ?? DEFAULT_REVIEW_GATE;
  return {
    enabled: g.enabled,
    mode: g.mode,
    steps: [...g.steps],
    baseBranch: g.baseBranch ?? '',
    maxLines: g.maxLines === null ? '' : String(g.maxLines),
    maxFiles: g.maxFiles === null ? '' : String(g.maxFiles),
    ignorePaths: lines(g.ignorePaths),
    protectedPaths: lines(g.protectedPaths),
    testPathPatterns: lines(g.testPathPatterns),
    requireTestChange: g.requireTestChange,
    buildCommand: g.buildCommand ?? '',
    testCommand: g.testCommand ?? '',
    commandTimeoutSec: String(g.commandTimeoutSec),
    reviewEnabled: r.enabled,
    reviewFocus: r.focus,
    reviewModel: r.model ?? '',
    reviewMaxSeverity: r.maxFindingsSeverity,
    reviewSteps: [...r.steps],
  };
}

/** One glob per line: trimmed, blank lines dropped. */
export function parseGlobs(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

function parseCount(text: string): { value: number | null; problem?: string } {
  const t = text.trim();
  if (t === '') return { value: null };
  if (!/^\d+$/.test(t)) return { value: null, problem: 'Enter a whole number or leave empty.' };
  const n = Number(t);
  if (n < 1 || n > GATE_LIMITS.countMax)
    return { value: null, problem: `Enter 1-${GATE_LIMITS.countMax}, or leave empty.` };
  return { value: n };
}

/**
 * The changed keys of `form` against `current` as a `gates` patch (empty text -> null, globs trimmed) plus the
 * client-side problems (mirroring ProjectGatesSchema). Arrays are compared by value.
 */
export function buildGatesPatch(
  current: ProjectGates,
  form: GatesFormState,
): { patch: Partial<ProjectGates>; problems: GatesFormProblems } {
  const patch: Partial<ProjectGates> = {};
  const problems: GatesFormProblems = {};
  const same = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);

  if (form.enabled !== current.enabled) patch.enabled = form.enabled;
  if (form.mode !== current.mode) patch.mode = form.mode;
  const steps = GATE_STEPS.filter((s) => form.steps.includes(s));
  if (!same(steps, current.steps)) patch.steps = steps;

  const base = form.baseBranch.trim();
  if (base.length > GATE_LIMITS.baseBranchMax) problems.baseBranch = `At most ${GATE_LIMITS.baseBranchMax} characters.`;
  else if ((base || null) !== current.baseBranch) patch.baseBranch = base || null;

  for (const key of ['maxLines', 'maxFiles'] as const) {
    const r = parseCount(form[key]);
    if (r.problem) problems[key] = r.problem;
    else if (r.value !== current[key]) patch[key] = r.value;
  }

  for (const key of ['ignorePaths', 'protectedPaths', 'testPathPatterns'] as const) {
    const globs = parseGlobs(form[key]);
    if (globs.length > GATE_LIMITS.globsPerList) problems[key] = `At most ${GATE_LIMITS.globsPerList} patterns.`;
    else if (globs.some((g) => g.length > GATE_LIMITS.globMax))
      problems[key] = `Each pattern at most ${GATE_LIMITS.globMax} characters.`;
    else if (!same(globs, current[key])) patch[key] = globs;
  }

  if (form.requireTestChange !== current.requireTestChange) patch.requireTestChange = form.requireTestChange;

  for (const key of ['buildCommand', 'testCommand'] as const) {
    const cmd = form[key].trim();
    if (cmd.length > GATE_LIMITS.commandMax) problems[key] = `At most ${GATE_LIMITS.commandMax} characters.`;
    else if ((cmd || null) !== current[key]) patch[key] = cmd || null;
  }

  const t = form.commandTimeoutSec.trim();
  const secs = /^\d+$/.test(t) ? Number(t) : NaN;
  if (!(secs >= GATE_LIMITS.timeoutMinSec && secs <= GATE_LIMITS.timeoutMaxSec)) {
    problems.commandTimeoutSec = `Enter ${GATE_LIMITS.timeoutMinSec}-${GATE_LIMITS.timeoutMaxSec} seconds.`;
  } else if (secs !== current.commandTimeoutSec) patch.commandTimeoutSec = secs;

  // A PATCH replaces `review` as a whole object: send it complete when any part changed.
  const cur = current.review ?? DEFAULT_REVIEW_GATE;
  const review = {
    enabled: form.reviewEnabled,
    focus: form.reviewFocus,
    model: form.reviewModel === '' ? null : form.reviewModel,
    maxFindingsSeverity: form.reviewMaxSeverity,
    steps: GATE_STEPS.filter((s) => form.reviewSteps.includes(s)),
  };
  if (
    review.enabled !== cur.enabled ||
    review.focus !== cur.focus ||
    review.model !== cur.model ||
    review.maxFindingsSeverity !== cur.maxFindingsSeverity ||
    !same(review.steps, cur.steps)
  ) {
    patch.review = review;
  }

  return { patch, problems };
}

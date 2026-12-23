// Pure logic of the /awm:awm-review skill: review levels, the `review: <file>:<line> <summary>` subtask titles, findings
// validation and the mapping of findings to subtasks (with de-duplication against earlier reviews). No I/O, no side
// effects on import.

/** The reviewer models the plugin knows (REVIEW_MODELS in @awm/shared). */
export const REVIEW_MODELS = ['haiku', 'sonnet', 'opus', 'fable'];

/** Review levels in ascending order: the reviewer model and the largest diff (changed lines) the level is picked for. */
export const LEVELS = {
  low: { model: 'haiku', maxLines: 200 },
  medium: { model: 'sonnet', maxLines: 1000 },
  high: { model: 'opus', maxLines: Infinity },
};

/** Subtask title limit on the server (AddSubtasksInput). */
const TITLE_MAX = 300;
const SUMMARY_MAX = 200;
const SCENARIO_MAX = 20000;
const SCENARIO_LINE_MAX = 200;
/** Task note limit on the server (AddNoteInput.text). */
const NOTE_MAX = 20000;
/** Lines this close together in the same file count as the same finding. */
const LINE_WINDOW = 3;
const VERDICTS = new Set(['confirmed', 'uncertain', 'rejected']);
const SEVERITIES = ['low', 'medium', 'high'];
/** Severity ranks of the review gate (shared REVIEW_SEVERITY_RANK): none < low < medium < high. */
const SEVERITY_RANK = { none: 0, low: 1, medium: 2, high: 3 };
const TITLE_RE = /^review: (\S+?)(?::(\d+))? (.+)$/;

/** `text` cut to `max` chars, ending in an ellipsis when it was cut. */
const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** `{ level, model }`: `override` when it names a level, else the first level whose `maxLines` covers `lines`. */
export function levelFor(lines, override) {
  if (typeof override === 'string' && Object.hasOwn(LEVELS, override))
    return { level: override, model: LEVELS[override].model };
  const level = Object.keys(LEVELS).find((name) => lines <= LEVELS[name].maxLines) ?? 'high';
  return { level, model: LEVELS[level].model };
}

/** The subtask title of a finding: `review: <file>:<line> <summary>` (no `:<line>` without a line), max 300 chars. */
export function findingTitle(f) {
  const where = Number.isInteger(f.line) && f.line >= 1 ? `${f.file}:${f.line}` : `${f.file}`;
  return clip(`review: ${where} ${f.summary}`.replace(/\s+/g, ' ').trim(), TITLE_MAX);
}

/** `{ file, line|null, summary }` for a `review:` title, else null. */
export function parseReviewTitle(title) {
  if (typeof title !== 'string') return null;
  const m = TITLE_RE.exec(title);
  if (!m) return null;
  return { file: m[1], line: m[2] === undefined ? null : Number(m[2]), summary: m[3] };
}

/** Lowercase, whitespace collapsed, trailing `.;:!` removed. */
export function normalizeSummary(s) {
  return String(s)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;:!]+$/, '')
    .trim();
}

const normFile = (file) => String(file).replace(/\\/g, '/');
const hasLine = (n) => Number.isInteger(n) && n >= 1;

/** True when finding `f` is the same as `existing` (both `{ file, line?, summary }`): same file and same summary or nearby lines. */
export function isDuplicate(f, existing) {
  if (normFile(f.file) !== normFile(existing.file)) return false;
  if (normalizeSummary(f.summary) === normalizeSummary(existing.summary)) return true;
  return hasLine(f.line) && hasLine(existing.line) && Math.abs(f.line - existing.line) <= LINE_WINDOW;
}

/**
 * Checks the reviewer's JSON (`{ findings: [...] }` or a bare array). Returns `{ valid, invalid }`: `valid` are the
 * normalized findings (`file` with `/`, trimmed `summary`; `line` and `scenario` only when given), `invalid` is
 * `[{ index, error }]` (`index` -1 = the document itself).
 */
export function validateFindings(json) {
  const items = Array.isArray(json)
    ? json
    : json && typeof json === 'object' && Array.isArray(json.findings)
      ? json.findings
      : null;
  if (!items)
    return { valid: [], invalid: [{ index: -1, error: 'expected { "findings": [...] } or an array of findings' }] };
  const valid = [];
  const invalid = [];
  items.forEach((item, index) => {
    const error = checkFinding(item);
    if (typeof error === 'string') {
      invalid.push({ index, error });
      return;
    }
    valid.push(error);
  });
  return { valid, invalid };
}

/** The note text of a finding's subtask: `Severity: x` as the first line (when given), then the scenario; '' when neither. */
export function scenarioNote(f) {
  const parts = [];
  if (f.severity) parts.push(`Severity: ${f.severity}`);
  if (f.scenario) parts.push(f.scenario);
  return parts.join('\n\n');
}

/**
 * The verdict of a review, the same rule as the shared `reviewFindingsSummary` (pinned by a table test): `maxSeverity` is
 * the highest severity among the CONFIRMED findings (missing severity = medium; `none` without confirmed ones); the
 * verdict is `fail` when it ranks above `maxFindingsSeverity` (default `low`), else `pass`. Uncertain and rejected
 * findings never fail. `filed` = the number of review subtasks created by this run.
 */
export function computeVerdict(valid, maxFindingsSeverity = 'low', filed = 0) {
  const counts = { confirmed: 0, uncertain: 0, rejected: 0, filed };
  let maxSeverity = 'none';
  for (const f of valid) {
    counts[f.verdict]++;
    if (f.verdict !== 'confirmed') continue;
    const sev = f.severity ?? 'medium';
    if (SEVERITY_RANK[sev] > SEVERITY_RANK[maxSeverity]) maxSeverity = sev;
  }
  const max = Object.hasOwn(SEVERITY_RANK, maxFindingsSeverity) ? maxFindingsSeverity : 'low';
  return { verdict: SEVERITY_RANK[maxSeverity] > SEVERITY_RANK[max] ? 'fail' : 'pass', counts, maxSeverity };
}

/** An error message for a bad finding, else the normalized finding. */
function checkFinding(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return 'finding must be an object';
  if (typeof item.file !== 'string' || item.file.trim() === '') return 'file must be a non-empty string';
  if (typeof item.summary !== 'string' || item.summary.trim().length < 1 || item.summary.trim().length > SUMMARY_MAX) {
    return `summary must be 1..${SUMMARY_MAX} characters`;
  }
  if (typeof item.verdict !== 'string' || !VERDICTS.has(item.verdict))
    return 'verdict must be confirmed, uncertain or rejected';
  if (item.line != null && (!Number.isInteger(item.line) || item.line < 1)) return 'line must be an integer >= 1';
  if (item.scenario != null && (typeof item.scenario !== 'string' || item.scenario.length > SCENARIO_MAX)) {
    return `scenario must be a string of at most ${SCENARIO_MAX} characters`;
  }
  if (item.severity != null && !SEVERITIES.includes(item.severity)) return 'severity must be low, medium or high';
  const out = { file: normFile(item.file.trim()), summary: item.summary.trim(), verdict: item.verdict };
  if (item.severity != null) out.severity = item.severity;
  if (item.line != null) out.line = item.line;
  if (item.scenario != null) out.scenario = item.scenario;
  return out;
}

/**
 * Parses `title` as a review title of file `file` (which may contain spaces, unlike `parseReviewTitle`'s `\S+`):
 * `{ file, line|null, summary }`, or null when the title does not start with `review: <file>` + `:<line> ` / ` `.
 */
function parseTitleForFile(title, file) {
  const prefix = `review: ${file}`;
  if (typeof title !== 'string' || !title.startsWith(prefix)) return null;
  const m = /^(?::(\d+))? (.+)$/.exec(title.slice(prefix.length));
  return m ? { file, line: m[1] === undefined ? null : Number(m[1]), summary: m[2] } : null;
}

/** The parsed form of a finding's own title (what a later review will see), so clipped titles still match. */
function effective(f, title) {
  return (
    parseTitleForFile(title, f.file) ??
    parseReviewTitle(title) ?? { file: f.file, line: hasLine(f.line) ? f.line : null, summary: f.summary }
  );
}

/**
 * Maps validated findings to board changes. `subtasks` are the task's subtasks. Returns
 * `{ create: [{ finding, title }], skipped: [{ title, existingTitle, existingStatus }], attach, others }`:
 * - confirmed findings that match no existing `review:` subtask (any status) and no earlier finding of the batch are
 *   created; the others are skipped (`existingStatus` is `batch` for a duplicate within the batch). Existing titles are
 *   read against the finding's own file first, so paths with spaces still match;
 * - `attach` is `[{ subtaskId, text }]`: a skipped finding with a `scenario` whose existing subtask has no notes yet
 *   gets its scenario as a note (once per subtask; only the exact same file, line and summary, never a near-line or
 *   hand-made subtask), so a scenario lost to an earlier partial failure is not lost for good;
 * - `others` are the uncertain and rejected findings (never filed).
 */
export function planApply(findings, subtasks) {
  const existing = [];
  for (const s of Array.isArray(subtasks) ? subtasks : []) {
    if (!s || s.deletedAt) continue;
    existing.push({ id: s.id, title: s.title, status: s.status, notes: s.notes, parsed: parseReviewTitle(s.title) });
  }
  const create = [];
  const skipped = [];
  const attach = [];
  const others = [];
  const batch = []; // { title, parsed } of the findings created so far
  const attached = new Set();
  const matches = (eff, title, parsed, file) =>
    title === eff.title || isDuplicateOf(eff, parseTitleForFile(title, file) ?? parsed);
  for (const f of findings) {
    if (f.verdict !== 'confirmed') {
      others.push(f);
      continue;
    }
    const title = findingTitle(f);
    const eff = { ...effective(f, title), title };
    const hit = existing.find((e) => matches(eff, e.title, e.parsed, f.file));
    if (hit) {
      skipped.push({ title, existingTitle: hit.title, existingStatus: hit.status });
      const hasNotes = typeof hit.notes === 'string' && hit.notes.trim() !== '';
      if (scenarioNote(f) && hit.id && !hasNotes && !attached.has(hit.id) && isSameFinding(eff, hit.parsed)) {
        attached.add(hit.id);
        attach.push({ subtaskId: hit.id, text: scenarioNote(f) });
      }
      continue;
    }
    const inBatch = batch.find((b) => matches(eff, b.title, b.parsed, f.file));
    if (inBatch) {
      skipped.push({ title, existingTitle: inBatch.title, existingStatus: 'batch' });
      continue;
    }
    create.push({ finding: f, title });
    batch.push({ title, parsed: eff });
  }
  return { create, skipped, attach, others };
}

/** The exact finding (same file, same line, same summary up to case/spacing), not merely a near-line or similar one. */
function isSameFinding(eff, parsed) {
  if (!parsed || normFile(eff.file) !== normFile(parsed.file)) return false;
  if ((eff.line ?? null) !== (parsed.line ?? null)) return false;
  return normalizeSummary(eff.summary) === normalizeSummary(parsed.summary);
}

/** isDuplicate that tolerates a title that does not parse (null). */
const isDuplicateOf = (f, parsed) => parsed !== null && parsed !== undefined && isDuplicate(f, parsed);

/** First non-empty line of a scenario, clipped to 200 chars; '' when there is none. */
function firstLine(text) {
  if (typeof text !== 'string') return '';
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== '');
  return line ? clip(line, SCENARIO_LINE_MAX) : '';
}

/**
 * The aggregated task note of a review: the uncertain/rejected findings that were not filed, "no issues found" when the
 * review found nothing at all, '' when there is nothing more to say (findings were filed, or only duplicates skipped:
 * `skippedCount`). At most 20000 chars (the server's note limit): the list is cut at a whole line and ends with
 * `… and N more`.
 */
export function othersNote({ level, baseSha, others = [], createdCount = 0, skippedCount = 0 }) {
  const parts = [];
  if (level) parts.push(level);
  if (baseSha) parts.push(`base \`${String(baseSha).slice(0, 7)}\``);
  const head = parts.length > 0 ? `Review (${parts.join(', ')})` : 'Review';
  if (others.length === 0) return createdCount === 0 && skippedCount === 0 ? `${head}: no issues found.` : '';
  const lines = others.map((f) => {
    const where = hasLine(f.line) ? `${f.file}:${f.line}` : f.file;
    const scenario = firstLine(f.scenario);
    return `- \`${where}\` ${f.summary} (${f.verdict})${scenario ? `: ${scenario}` : ''}`;
  });
  const out = [
    `${head}: ${createdCount} finding(s) filed as review: subtasks; ${others.length} uncertain/rejected not filed:`,
  ];
  let length = out[0].length;
  for (let i = 0; i < lines.length; i++) {
    const tail = i + 1 < lines.length ? `\n… and ${lines.length - i - 1} more`.length : 0;
    if (length + 1 + lines[i].length + tail > NOTE_MAX) {
      out.push(`… and ${lines.length - i} more`);
      break;
    }
    out.push(lines[i]);
    length += 1 + lines[i].length;
  }
  return out.join('\n');
}

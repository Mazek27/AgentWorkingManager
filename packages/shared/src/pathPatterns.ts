/**
 * Path patterns of advisory path reservations (reserve_paths): pure and dependency-free.
 *
 * - Paths are repo-relative; backslashes become `/`, leading `./`, `.` segments, repeated and trailing slashes go.
 * - Glob chars: `*` and `?` match within one segment (`*` any run, `?` one char); a whole `**` segment matches zero
 *   or more segments. A `**` inside a longer segment behaves like `*`.
 * - A pattern without glob chars is a directory prefix: it matches itself and everything below it.
 *   A pattern with glob chars matches only the paths it describes (use `dir/**` for a whole tree).
 */

const GLOB_CHARS_RE = /[*?]/;

/** Normalised form of a path or pattern: `/` separators, no leading `./`, no empty or `.` segments. */
export function normalizePathPattern(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s !== '' && s !== '.')
    .join('/');
}

/** Whether a pattern contains a glob char (`*` or `?`). */
export function isGlobPattern(pattern: string): boolean {
  return GLOB_CHARS_RE.test(pattern);
}

/** Segments of a pattern; a literal pattern gets a trailing `**` (it covers everything below it). */
function patternSegments(pattern: string): string[] {
  const norm = normalizePathPattern(pattern);
  const segs = norm === '' ? [] : norm.split('/');
  return isGlobPattern(norm) ? segs : [...segs, '**'];
}

const segmentRegexCache = new Map<string, RegExp>();

/** Regex for one glob segment (`*` / `**` -> any run without `/`, `?` -> one char). */
function segmentRegex(seg: string): RegExp {
  let re = segmentRegexCache.get(seg);
  if (!re) {
    let src = '';
    for (const ch of seg) {
      if (ch === '*') src += src.endsWith('[^/]*') ? '' : '[^/]*';
      else if (ch === '?') src += '[^/]';
      else src += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    re = new RegExp(`^${src}$`);
    if (segmentRegexCache.size > 1000) segmentRegexCache.clear();
    segmentRegexCache.set(seg, re);
  }
  return re;
}

/** Literal text before the first and after the last glob char of a segment. */
function literalEnds(seg: string): [string, string] {
  const first = seg.search(GLOB_CHARS_RE);
  let last = -1;
  for (let i = seg.length - 1; i >= 0; i--) {
    if (seg[i] === '*' || seg[i] === '?') {
      last = i;
      break;
    }
  }
  return [seg.slice(0, first), seg.slice(last + 1)];
}

/** Whether two segments can name the same entry (exact for literal/glob pairs, approximate for two globs). */
function segmentsOverlap(a: string, b: string): boolean {
  const ga = isGlobPattern(a);
  const gb = isGlobPattern(b);
  if (!ga && !gb) return a === b;
  if (!ga) return segmentRegex(b).test(a);
  if (!gb) return segmentRegex(a).test(b);
  const [preA, sufA] = literalEnds(a);
  const [preB, sufB] = literalEnds(b);
  return (preA.startsWith(preB) || preB.startsWith(preA)) && (sufA.endsWith(sufB) || sufB.endsWith(sufA));
}

/** Whether some path matches both segment lists (`**` = zero or more segments). */
function segmentListsOverlap(a: string[], b: string[]): boolean {
  const memo = new Map<number, boolean>();
  const width = b.length + 1;
  const go = (i: number, j: number): boolean => {
    const key = i * width + j;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let res: boolean;
    if (i === a.length && j === b.length) res = true;
    else if (i < a.length && a[i] === '**') res = go(i + 1, j) || (j < b.length && go(i, j + 1));
    else if (j < b.length && b[j] === '**') res = go(i, j + 1) || (i < a.length && go(i + 1, j));
    else if (i === a.length || j === b.length) res = false;
    else res = segmentsOverlap(a[i] as string, b[j] as string) && go(i + 1, j + 1);
    memo.set(key, res);
    return res;
  };
  return go(0, 0);
}

/**
 * Whether `path` falls under `pattern`: a literal pattern matches itself and everything below it, a glob pattern
 * the paths it describes. Glob chars in `path` are taken literally.
 */
export function pathMatchesPattern(path: string, pattern: string): boolean {
  const norm = normalizePathPattern(path);
  const pathSegs = norm === '' ? [] : norm.split('/');
  const pat = patternSegments(pattern);
  const memo = new Map<number, boolean>();
  const width = pat.length + 1;
  const go = (i: number, j: number): boolean => {
    const key = i * width + j;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let res: boolean;
    if (j === pat.length) res = i === pathSegs.length;
    else if (pat[j] === '**') res = go(i, j + 1) || (i < pathSegs.length && go(i + 1, j));
    else if (i === pathSegs.length) res = false;
    else {
      const seg = pat[j] as string;
      const p = pathSegs[i] as string;
      res = (isGlobPattern(seg) ? segmentRegex(seg).test(p) : seg === p) && go(i + 1, j + 1);
    }
    memo.set(key, res);
    return res;
  };
  return go(0, 0);
}

/**
 * Whether two reservation patterns can cover a common path (advisory: overlap of two globs is approximate and errs
 * towards a warning). Equal patterns, a directory and anything below it, and a glob that matches a literal overlap.
 */
export function pathPatternsOverlap(a: string, b: string): boolean {
  if (normalizePathPattern(a) === normalizePathPattern(b)) return true;
  return segmentListsOverlap(patternSegments(a), patternSegments(b));
}

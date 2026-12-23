// Path patterns of advisory path reservations (reserve_paths). Dependency-free port of the matching half of
// packages/shared/src/pathPatterns.ts: KEEP IN SYNC (test/path-patterns.test.mjs mirrors the shared test cases).
// - Paths are repo-relative; backslashes become `/`, leading `./`, `.` segments, repeated and trailing slashes go.
// - `*` and `?` match within one segment; a whole `**` segment matches zero or more segments.
// - A pattern without glob chars is a directory prefix: it matches itself and everything below it.

const GLOB_CHARS_RE = /[*?]/;

/** Normalised form of a path or pattern: `/` separators, no leading `./`, no empty or `.` segments. */
export function normalizePathPattern(raw) {
  return String(raw)
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s !== '' && s !== '.')
    .join('/');
}

export function isGlobPattern(pattern) {
  return GLOB_CHARS_RE.test(pattern);
}

function patternSegments(pattern) {
  const norm = normalizePathPattern(pattern);
  const segs = norm === '' ? [] : norm.split('/');
  return isGlobPattern(norm) ? segs : [...segs, '**'];
}

const segmentRegexCache = new Map();

function segmentRegex(seg) {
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

/** Whether `path` falls under `pattern` (glob chars in `path` are taken literally). */
export function pathMatchesPattern(path, pattern) {
  const norm = normalizePathPattern(path);
  const pathSegs = norm === '' ? [] : norm.split('/');
  const pat = patternSegments(pattern);
  const memo = new Map();
  const width = pat.length + 1;
  const go = (i, j) => {
    const key = i * width + j;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let res;
    if (j === pat.length) res = i === pathSegs.length;
    else if (pat[j] === '**') res = go(i, j + 1) || (i < pathSegs.length && go(i + 1, j));
    else if (i === pathSegs.length) res = false;
    else {
      const seg = pat[j];
      res = (isGlobPattern(seg) ? segmentRegex(seg).test(pathSegs[i]) : seg === pathSegs[i]) && go(i + 1, j + 1);
    }
    memo.set(key, res);
    return res;
  };
  return go(0, 0);
}

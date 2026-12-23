// Does a branch's merge have to go through the merge-deploy lease? Only when it takes a reserved number (migration,
// protocol or plugin version). Which paths and lines mean that is the repository's: `.claude/awm.json`
// `numberedPaths` (globs) and `numberedLinePatterns` ([{file: <glob>, pattern: <regex>}], matched against the added
// and removed lines). Judged on the commits since the merge base (what a merge brings), not on uncommitted files.
import { matchesAny } from '../../hooks/scripts/gates.mjs';
import { readRepoSettings } from '../../hooks/scripts/lib.mjs';
import { git, repoRoot } from './git.mjs';

const isText = (v) => typeof v === 'string' && v.trim() !== '';

/** `{globs, patterns}` of the settings, null without `numberedPaths`; throws on a value it cannot judge by. */
function numberedConfig({ numberedPaths: globs, numberedLinePatterns: lines = [] }) {
  if (globs === undefined) return null;
  if (!Array.isArray(globs) || !globs.length || !globs.every(isText))
    throw new Error('numberedPaths in .claude/awm.json must be a non-empty array of globs');
  if (!Array.isArray(lines) || !lines.every((l) => isText(l?.file) && isText(l?.pattern)))
    throw new Error('numberedLinePatterns in .claude/awm.json must be an array of {file, pattern}');
  return { globs, patterns: lines.map((l) => ({ file: l.file, re: new RegExp(l.pattern) })) };
}

/** The `+` / `-` lines of one file's diff (the headers before the first hunk left out). */
function changedLines(top, base, path) {
  const args = ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', base, 'HEAD', '--'];
  const lines = git([...args, `:(literal)${path}`], { cwd: top }).split('\n');
  const first = lines.findIndex((l) => l.startsWith('@@'));
  return first < 0 ? [] : lines.slice(first).filter((l) => l.startsWith('+') || l.startsWith('-'));
}

function commitOf(top, ref) {
  try {
    return git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { cwd: top }).trim();
  } catch {
    return '';
  }
}

/**
 * `{needed, reasons, base}`: the reasons are the numbered files and `file: line` hits of HEAD since its merge base
 * with `base` (default origin/HEAD, else origin/main). Throws when it cannot tell.
 */
export function leaseNeed({ cwd = process.cwd(), base } = {}) {
  const top = repoRoot(cwd);
  if (!top) throw new Error('not a git repository');
  const config = numberedConfig(readRepoSettings(top));
  if (!config) return { needed: true, reasons: ['no numberedPaths in .claude/awm.json'], base: null };
  const ref = base ?? ['origin/HEAD', 'origin/main'].find((r) => commitOf(top, r));
  const sha = ref ? commitOf(top, ref) : '';
  if (!sha) throw new Error(`no such base ref: ${ref ?? 'origin/HEAD, origin/main'}`);
  const from = git(['merge-base', sha, 'HEAD'], { cwd: top }).trim();
  const files = git(['diff', '--name-only', '-z', '--no-renames', from, 'HEAD'], { cwd: top })
    .split('\0')
    .filter(Boolean);
  const reasons = [];
  for (const path of files) {
    if (matchesAny(path, config.globs)) {
      reasons.push(path);
      continue;
    }
    const res = config.patterns.filter((p) => matchesAny(path, [p.file])).map((p) => p.re);
    if (!res.length) continue;
    const hit = changedLines(top, from, path).find((l) => res.some((re) => re.test(l.slice(1))));
    if (hit) reasons.push(`${path}: ${hit.trim().slice(0, 160)}`);
  }
  return { needed: reasons.length > 0, reasons, base: ref };
}

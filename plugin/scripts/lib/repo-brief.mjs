// The repo-owned environment notes appended to delegation briefs (awm-delegate.mjs, awm-orchestrate.mjs):
// `.claude/awm-brief.md` of the current repository, or the file named by `briefFile` in `.claude/awm.json`.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { readRepoSettings } from '../../hooks/scripts/lib.mjs';
import { repoRoot } from './git.mjs';

export const REPO_BRIEF_FILE = '.claude/awm-brief.md';
export const REPO_BRIEF_MAX_CHARS = 3000;

/**
 * The `## Repository notes (<file>)` section of the repository around `cwd`, or '' (no repository, no file, empty
 * file). Never throws: a file that is unreadable, not a regular file or (after symlinks) outside the repository is
 * skipped with a stderr warning, so a checked-in awm.json or link cannot pull e.g. a key file into prompts.
 */
export function repoBrief(cwd = process.cwd()) {
  const root = repoRoot(cwd);
  if (!root) return '';
  const { briefFile } = readRepoSettings(root);
  const path = resolve(root, typeof briefFile === 'string' && briefFile.trim() ? briefFile.trim() : REPO_BRIEF_FILE);
  const name = relative(resolve(root), path).split(sep).join('/');
  let text;
  try {
    const real = realpathSync(path);
    const inside = relative(realpathSync(root), real);
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
      throw new Error('it is outside the repository');
    // A FIFO or device would block the read.
    if (!statSync(real).isFile()) throw new Error('it is not a regular file');
    text = readFileSync(real, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') process.stderr.write(`awm: repository notes ${name} skipped: ${err.message}\n`);
    return '';
  }
  text = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!text) return '';
  if (text.length > REPO_BRIEF_MAX_CHARS) {
    const head = text.slice(0, REPO_BRIEF_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '');
    text = `${head}\n[cut at ${REPO_BRIEF_MAX_CHARS} characters: read ${name} for the rest]`;
  }
  return `## Repository notes (${name})\n\n${text}`;
}

// The repo-owned environment notes appended to delegation briefs (awm-delegate.mjs, awm-orchestrate.mjs):
// `.claude/awm-brief.md` of the current repository, or the file named by `briefFile` in `.claude/awm.json`.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { readRepoSettings } from '../../hooks/scripts/lib.mjs';
import { git, repoRoot } from './git.mjs';

export const REPO_BRIEF_FILE = '.claude/awm-brief.md';
export const REPO_BRIEF_MAX_CHARS = 3000;

/**
 * The `## Repository notes (<file>)` section of the repository around `cwd`, or '' (no repository, no file, empty
 * file). Never throws. Only a tracked `.md` file of the repository, outside `.git/`, is read (all checked after
 * symlinks); anything else is skipped with a stderr warning, so a checked-in awm.json or link cannot pull e.g. `.env`
 * or a key file into prompts.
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
    if (inside.split(sep).some((part) => part.toLowerCase() === '.git')) throw new Error('it is under .git/');
    if (!/\.md$/i.test(inside)) throw new Error('it is not a .md file');
    // A FIFO or device would block the read.
    if (!statSync(real).isFile()) throw new Error('it is not a regular file');
    try {
      git(['ls-files', '--error-unmatch', '--', `:(literal)${inside.split(sep).join('/')}`], { cwd: root });
    } catch {
      throw new Error('it is not tracked by git');
    }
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

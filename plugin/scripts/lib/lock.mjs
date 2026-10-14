// The merge + deploy lock of /awm:awm-orchestrate (pure parts of plugin/scripts/awm-lock.mjs). One protocol only:
// `flock` on a lock file that is never removed. The file existing means nothing (flock creates it, an empty file
// stays behind after every release), so never test for it, never delete it and never use a noclobber / mkdir scheme.
// awm-lock.mjs runs a detached holder `flock -w <wait> <lock> sh -c <HOLDER_SCRIPT>`, so the lock spans several tool
// calls: git runs as plain Bash calls in the worktree (the worktree guard refuses git inside `flock ... bash -c`) and
// MCP calls (post_message) fit inside the lock. A plain `flock <lock> <cmd>` user waits on the same lock.
// Importing this module has no side effects.

/** Holder lifetime when nobody releases it (a crashed orchestrator must not block the others forever). */
export const DEFAULT_TTL_SEC = 1800;
export const MAX_TTL_SEC = 7200;
/** How long `acquire` waits for the lock: below the 600 s limit of one Bash tool call. */
export const DEFAULT_WAIT_SEC = 540;
export const MAX_WAIT_SEC = 3600;

/** Owner file (written by the holder while it holds the lock) and the release file of one acquisition. */
export function lockPaths(lock, token = '') {
  return { owner: `${lock}.owner`, release: `${lock}.release.${token}` };
}

/**
 * The holder's shell script, run by `flock` once it holds the lock. Arguments: $1 owner file, $2 release file,
 * $3 token, $4 ttl seconds, $5 owner label. It writes the owner file (atomically: tmp + mv), waits until the release
 * file exists or the ttl runs out, then removes both files (never the lock file) and exits, which frees the lock.
 */
export const HOLDER_SCRIPT = [
  'tmp="$1.tmp.$$"',
  `printf 'token=%s\\npid=%s\\nowner=%s\\nsince=%s\\nttl=%s\\n' "$3" "$$" "$5" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$4" > "$tmp" && mv -f "$tmp" "$1"`,
  'i=0',
  'while [ ! -e "$2" ] && [ "$i" -lt "$4" ]; do sleep 1; i=$((i+1)); done',
  'rm -f "$1" "$2"',
].join('\n');

/** One line, no control characters, at most 200 chars: safe in the owner file. */
export function cleanOwner(text) {
  const s = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.slice(0, 200);
}

/** argv for `flock` (after the command name) that starts the holder of one acquisition. */
export function holderArgs({ lock, token, waitSec = DEFAULT_WAIT_SEC, ttlSec = DEFAULT_TTL_SEC, owner = '' }) {
  const { owner: ownerFile, release } = lockPaths(lock, token);
  return ['-w', String(waitSec), lock, 'sh', '-c', HOLDER_SCRIPT, 'awm-lock', ownerFile, release, token, String(ttlSec), cleanOwner(owner)];
}

/** Parses the owner file (`key=value` lines) into {token, pid, owner, since, ttl}; null for empty / unreadable text. */
export function parseOwner(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const out = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  if (!out.token) return null;
  return {
    token: out.token,
    pid: Number.parseInt(out.pid, 10) || null,
    owner: out.owner ?? '',
    since: out.since ?? null,
    ttl: Number.parseInt(out.ttl, 10) || null,
  };
}

/** `owner=<label> pid=<n> since=<iso>` for messages. */
export function describeOwner(o) {
  if (!o) return 'a plain flock user (no owner file)';
  return [o.owner ? `owner=${o.owner}` : null, o.pid ? `pid=${o.pid}` : null, o.since ? `since=${o.since}` : null, `token=${o.token}`]
    .filter(Boolean)
    .join(' ');
}

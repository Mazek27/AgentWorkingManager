// PostToolUse on Bash / PowerShell: after a successful `git commit`, link the new commit (SHA + the files it
// changed, from `git show --name-only`) to an AWM task via POST /api/tasks/:id/links, attributed to the
// session's agent. Task = `[awm:<taskId>]` marker in the commit message (or command), else the session's
// current task. Best effort: no commit SHA in the output or git failures -> silently nothing; an unreachable
// server -> the link is queued in the outbox (sendOrQueue) and sent with its original time later.
import { execFileSync } from 'node:child_process';
import { ApiError, commitMarker, commitShaFrom, debug, emit, isGitCommit, loadState, main, outputText, sendOrQueue } from './lib.mjs';

// Per-call / per-entry caps of AddLinksInput (LINK_LIMITS in @awm/shared; keep in sync).
const MAX_FILES = 100;
const MAX_PATH = 500;
const GIT_TIMEOUT_MS = 3000;

/** Full SHA, message and changed files of a commit, or null when git fails (not a repo, other repo, timeout). */
function gitCommit(sha, cwd) {
  try {
    const out = execFileSync(
      'git',
      ['-c', 'core.quotepath=off', 'show', '--no-color', '--name-only', '--format=%H%x1f%B%x1e', sha, '--'],
      { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const [head, rest = ''] = out.split('\x1e');
    const [full, message = ''] = head.split('\x1f');
    if (!/^[0-9a-f]{40}$/.test(full.trim())) return null;
    const files = rest
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter((f) => f && f.length <= MAX_PATH);
    return { sha: full.trim(), message, files: [...new Set(files)].slice(0, MAX_FILES) };
  } catch (err) {
    debug(`git show ${sha} failed: ${err && err.message ? err.message : String(err)}`);
    return null;
  }
}

await main(async (input) => {
  const sessionId = input.session_id;
  const command = input.tool_input && input.tool_input.command;
  if (!sessionId || !isGitCommit(command)) return;
  const short = commitShaFrom(outputText(input.tool_response));
  if (!short) return; // nothing committed (or -q / failed)

  const state = loadState(sessionId);
  const commit = gitCommit(short, input.cwd || process.cwd());
  const taskId = commitMarker(commit && commit.message) || commitMarker(command) || state.taskId;
  if (!taskId) return;

  const sha = commit ? commit.sha : short;
  const files = commit ? commit.files : [];
  const path = `/api/tasks/${encodeURIComponent(taskId)}/links`;
  const send = (body) => sendOrQueue(path, { method: 'POST', body, agentId: state.agentId, sessionId });
  let linkedFiles = files.length;
  let sent;
  try {
    sent = await send(files.length > 0 ? { commits: [sha], files } : { commits: [sha] });
  } catch (err) {
    // A file path the server rejects must not lose the commit link: retry with the SHA only.
    if (!(err instanceof ApiError && err.status === 400 && files.length > 0)) throw err;
    sent = await send({ commits: [sha] });
    linkedFiles = 0;
  }
  if (sent.status === 'queued') {
    emit({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: `AWM: server unreachable; commit ${sha.slice(0, 7)} link queued and will be sent when the board is back.`,
      },
    });
    return;
  }
  const filesText = linkedFiles > 0 ? ` and ${linkedFiles} file(s)` : '';
  emit({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: `AWM: linked commit ${sha.slice(0, 7)}${filesText} to task #${taskId} (no add_links needed for it).`,
    },
  });
});

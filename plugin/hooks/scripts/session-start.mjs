// SessionStart (startup/resume/clear/compact): inject the project's notes (short form), open AWM tasks,
// its task template names, its Definition of Done, the plugin/server versions + the agent protocol. Records the
// first start's versions as the baseline of the Stop hook's version check (awm-update).
import {
  ApiError,
  OPEN_STATUSES,
  agentName,
  api,
  isStale,
  baseUrl,
  DOC_SCRIPT_PATH,
  dodLines,
  emit,
  heartbeat,
  inbox,
  loadState,
  messagePreview,
  main,
  metaFromSettled,
  normalizePath,
  pluginVersion,
  projectNameFromCwd,
  protocolLines,
  protocolMismatchLine,
  pruneLocks,
  saveState,
  shortenNotes,
  templatesLine,
  versionsLine,
} from './lib.mjs';

const MAX_TASKS = 15;
const HANDOFF_LIMIT = 3;
const FOLLOW_UP_MAX = 160;

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** `- '<title>' #<taskId>: <remaining>` for recent handoffs that left something open. */
function followUpLines(handoffs) {
  return (Array.isArray(handoffs) ? handoffs : [])
    .filter((h) => h && typeof h.remaining === 'string' && h.remaining.trim() !== '')
    .map((h) => `- '${h.title}' #${h.taskId}: ${clip(h.remaining.trim().replace(/\s+/g, ' '), FOLLOW_UP_MAX)}`);
}
/** `Project notes (v<n>):` + the short form (+ a truncation hint); [] when there are none. */
function notesLines(notes) {
  if (!notes || typeof notes.notes !== 'string' || notes.notes.trim() === '') return [];
  const short = shortenNotes(notes.notes);
  const lines = [`Project notes (v${notes.version}):`, short.text];
  if (short.truncated) lines.push('… (truncated; get_project_notes for the rest)');
  return lines;
}

const STATUS_ORDER = { in_progress: 0, blocked: 1, todo: 2 };


function resumeLine(state) {
  if (state.taskId) {
    const title = state.taskTitle ? ` '${state.taskTitle}'` : '';
    const agent = state.agentId ? ` as agent ${state.agentId}` : '';
    return `You were working on task #${state.taskId}${title}${agent} — continue from there (reuse that agentId).`;
  }
  if (state.agentId) return `You are already registered as agent ${state.agentId} — reuse that agentId.`;
  return '';
}

const notReady = (t) => t.isReady === false;
const orphaned = (t) => t.orphaned === true;

/**
 * `- [status] title (done/total subtasks) #id`, plus ` (held by <name>)` when a live other agent holds it,
 * ` (orphaned: ...)` when its agent stopped responding, ` waiting on #a, #b` when a prerequisite
 * (blockedBy) is not done, and ` [needs input: N]` when it has open questions to the human.
 */
function taskLine(t, myAgentId) {
  const c = t.subtaskCounts;
  const counts = c && c.total > 0 ? ` (${c.done}/${c.total} subtasks)` : '';
  const a = t.assignedAgent;
  const held = a && a.id !== myAgentId && !isStale(a) ? ` (held by ${a.name})` : '';
  const orphan = orphaned(t) && (!a || a.id !== myAgentId) ? ' (orphaned: its agent stopped responding; claim_task to take over)' : '';
  const deps = Array.isArray(t.blockedBy) ? t.blockedBy : [];
  const waiting = notReady(t) && deps.length > 0 ? ` waiting on ${deps.map((id) => `#${id}`).join(', ')}` : '';
  const input = t.openQuestions > 0 ? ` [needs input: ${t.openQuestions}]` : '';
  return `- [${t.status}] ${t.title}${counts} #${t.id}${held}${orphan}${waiting}${input}`;
}

await main(async (input) => {
  pruneLocks();
  const cwd = input.cwd || process.cwd();
  const url = baseUrl();
  const state = loadState(input.session_id);
  const folder = projectNameFromCwd(cwd);

  // The heartbeat (resume after idle) settles before the task list is read, so our own tasks are not orphaned.
  const [projectsRes, metaRes] = await Promise.allSettled([api('/api/projects'), api('/api/meta'), heartbeat(state.agentId)]);
  if (projectsRes.status === 'rejected') {
    const needsToken = projectsRes.reason instanceof ApiError && projectsRes.reason.status === 401;
    emit({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: needsToken
          ? `AWM server at ${url} requires a token — set AWM_TOKEN (see ~/.awm/token on the server).`
          : `AWM server not reachable at ${url} — start it with \`pnpm serve\` in the AWM repo; MCP tools will fail until then.`,
      },
    });
    return;
  }
  const projects = projectsRes.value;

  const wantedName = folder.toLowerCase();
  const wantedPath = normalizePath(cwd);
  const list = Array.isArray(projects) ? projects : [];
  const project =
    list.find((p) => String(p.name || '').toLowerCase() === wantedName) ||
    list.find((p) => p.rootPath && normalizePath(p.rootPath) === wantedPath);

  const lines = [`AWM task board (${url})`];
  let templates = '';
  let dod = [];
  if (project) {
    const pid = encodeURIComponent(project.id);
    // /handoffs, /notes and /templates are missing on older servers (404): ignore them.
    const [tasks, handoffs, notes, tpls] = await Promise.all([
      api(`/api/projects/${pid}/tasks`).catch(() => []),
      api(`/api/projects/${pid}/handoffs?limit=${HANDOFF_LIMIT}`).catch(() => []),
      api(`/api/projects/${pid}/notes`).catch(() => null),
      api(`/api/projects/${pid}/templates`).catch(() => []),
    ]);
    templates = templatesLine(tpls);
    // definitionOfDone comes with the project (GET /api/projects); missing on older servers.
    dod = dodLines(project.definitionOfDone);
    const open = (Array.isArray(tasks) ? tasks : [])
      .filter((t) => OPEN_STATUSES.includes(t.status))
      .map((t, i) => ({ t, i }))
      // By status, then ready before waiting, then orphaned first, then board order.
      .sort(
        (a, b) =>
          STATUS_ORDER[a.t.status] - STATUS_ORDER[b.t.status] ||
          Number(notReady(a.t)) - Number(notReady(b.t)) ||
          Number(orphaned(b.t)) - Number(orphaned(a.t)) ||
          a.i - b.i,
      )
      .map(({ t }) => t);
    lines[0] += ` — project "${project.name}" (projectId ${project.id})`;
    lines.push(...notesLines(notes));
    if (open.length === 0) {
      lines.push('No open tasks. Create one with create_task before starting work.');
    } else {
      lines.push(`Open tasks (${open.length}):`);
      for (const t of open.slice(0, MAX_TASKS)) lines.push(taskLine(t, state.agentId));
      if (open.length > MAX_TASKS) lines.push(`- … and ${open.length - MAX_TASKS} more (list_tasks)`);
    }
    const followUps = followUpLines(handoffs);
    if (followUps.length > 0) lines.push('Open follow-ups from recent handoffs:', ...followUps);
  } else {
    lines.push(`No tasks yet for project "${folder}" (register_agent creates it).`);
  }

  const resume = resumeLine(state);
  if (resume) lines.push(resume);
  if (state.agentId) {
    const box = await inbox(state.agentId).catch(() => null);
    if (box && box.unread > 0) {
      const latest = box.latest ? `, latest from ${messagePreview(box.latest)}` : '';
      lines.push(`Inbox: ${box.unread} unread AWM message(s)${latest} — call read_messages.`);
    }
  }
  const meta = metaFromSettled(metaRes);
  const running = pluginVersion();
  lines.push(versionsLine(running, meta));
  const mismatch = meta === null ? '' : protocolMismatchLine(meta.protocolVersion);
  if (mismatch) lines.push(mismatch);
  // Baseline for the Stop hook's version check after a finished task (awm-update): the first start wins.
  if (input.session_id && !state.versionBaseline) {
    saveState(input.session_id, {
      versionBaseline: { pluginVersion: running, serverVersion: meta ? meta.serverVersion : '', serverProtocol: meta ? meta.protocolVersion : null },
    });
  }
  if (templates) lines.push(templates);
  lines.push(...dod);
  lines.push(...protocolLines(agentName(input.session_id), DOC_SCRIPT_PATH));

  emit({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.join('\n') } });
});

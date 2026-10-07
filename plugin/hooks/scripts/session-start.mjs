// SessionStart (startup/resume/clear/compact): inject the project's open AWM tasks + the agent protocol.
import { OPEN_STATUSES, agentName, api, baseUrl, emit, loadState, main, normalizePath, projectNameFromCwd } from './lib.mjs';

const MAX_TASKS = 15;
const STATUS_ORDER = { in_progress: 0, blocked: 1, todo: 2 };

/** Agent protocol; `name` is this session's agent name (unique per session, see agentName in lib.mjs). */
const protocol = (name) => [
  'Protocol (AWM MCP tools):',
  `1. register_agent (name "${name}", project = folder name, rootPath = cwd); keep agentId and pass it to EVERY AWM call.`,
  '2. Pick an open task (update_task assignedAgentId) or create_task with a short "subtasks" plan.',
  '3. update_subtask -> in_progress before each step, -> done right after it.',
  '4. Stuck: set the subtask/task to blocked and add_note why.',
  '5. Finished: update_task status "done" with notes (what was done, what remains).',
].join('\n');

function resumeLine(state) {
  if (state.taskId) {
    const title = state.taskTitle ? ` '${state.taskTitle}'` : '';
    const agent = state.agentId ? ` as agent ${state.agentId}` : '';
    return `You were working on task #${state.taskId}${title}${agent} — continue from there (reuse that agentId).`;
  }
  if (state.agentId) return `You are already registered as agent ${state.agentId} — reuse that agentId.`;
  return '';
}

function taskLine(t) {
  const c = t.subtaskCounts;
  const counts = c && c.total > 0 ? ` (${c.done}/${c.total} subtasks)` : '';
  return `- [${t.status}] ${t.title}${counts} #${t.id}`;
}

await main(async (input) => {
  const cwd = input.cwd || process.cwd();
  const url = baseUrl();
  const state = loadState(input.session_id);
  const folder = projectNameFromCwd(cwd);

  let projects;
  try {
    projects = await api('/api/projects');
  } catch {
    emit({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: `AWM server not reachable at ${url} — start it with \`pnpm serve\` in the AWM repo; MCP tools will fail until then.`,
      },
    });
    return;
  }

  const wantedName = folder.toLowerCase();
  const wantedPath = normalizePath(cwd);
  const list = Array.isArray(projects) ? projects : [];
  const project =
    list.find((p) => String(p.name || '').toLowerCase() === wantedName) ||
    list.find((p) => p.rootPath && normalizePath(p.rootPath) === wantedPath);

  const lines = [`AWM task board (${url})`];
  if (project) {
    const tasks = await api(`/api/projects/${encodeURIComponent(project.id)}/tasks`).catch(() => []);
    const open = (Array.isArray(tasks) ? tasks : [])
      .filter((t) => OPEN_STATUSES.includes(t.status))
      .map((t, i) => ({ t, i }))
      .sort((a, b) => STATUS_ORDER[a.t.status] - STATUS_ORDER[b.t.status] || a.i - b.i)
      .map(({ t }) => t);
    lines[0] += ` — project "${project.name}" (projectId ${project.id})`;
    if (open.length === 0) {
      lines.push('No open tasks. Create one with create_task before starting work.');
    } else {
      lines.push(`Open tasks (${open.length}):`);
      for (const t of open.slice(0, MAX_TASKS)) lines.push(taskLine(t));
      if (open.length > MAX_TASKS) lines.push(`- … and ${open.length - MAX_TASKS} more (list_tasks)`);
    }
  } else {
    lines.push(`No tasks yet for project "${folder}" (register_agent creates it).`);
  }

  const resume = resumeLine(state);
  if (resume) lines.push(resume);
  lines.push(protocol(agentName(input.session_id)));

  emit({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.join('\n') } });
});

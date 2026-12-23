// SessionStart (startup/resume/clear/compact): register this session's agent on the board (POST
// /api/agents/register; older servers: leave it to the model), then inject the project's notes and accepted decisions (short form),
// open AWM tasks (and the ones in review), its task template and label names, its Definition of Done, the review gate line,
// the project gates line, a warning on `awm init --hooks` entries with an outdated timeout, the plugin/server versions + the agent protocol, and show the user a one-line banner (systemMessage). The project is the git repository's main
// checkout, so worktrees share it. Records the first start's versions as the baseline of the Stop hook's
// version check (awm-update), and the project's gate settings (`gates`) for push-gate's fallback.
// Inside a subagent (`input.agent_id`: its own context was compacted, Claude Code 2.1.323+) it only restores the
// subagent's identity and task / step (subagentContext): the session context above belongs to the parent agent.

import { inboxAdvice } from './agent-types.mjs';
import { fetchReservations, reservationsLine } from './lib/path-reservations.mjs';
import {
  ApiError,
  agentCredentialOf,
  agentHeaders,
  agentLiveness,
  agentName,
  api,
  baseUrl,
  broadcastDigest,
  controlLine,
  DOC_SCRIPT_PATH,
  debug,
  dodLines,
  emit,
  ensureRegistered,
  fieldsLine,
  findProject,
  GATE_SCRIPT_PATH,
  gatesLine,
  heartbeatControl,
  inbox,
  inboxSummary,
  initHookTimeoutLine,
  inReviewLine,
  installedPluginVersion,
  isStale,
  labelsLine,
  loadState,
  loadSubagent,
  main,
  messagePreview,
  metaFromSettled,
  normalizeControl,
  OPEN_STATUSES,
  pluginBehindLine,
  pluginVersion,
  priorityRank,
  projectIdentity,
  protocolLines,
  protocolMismatchLine,
  pruneLocks,
  pruneSessionState,
  pruneSubagentFiles,
  rememberControl,
  reviewGateLine,
  saveState,
  settleBroadcasts,
  shortenNotes,
  templatesLine,
  verifySubagent,
  versionsLine,
} from './lib.mjs';
import { failedWritesLine } from './outbox.mjs';
import { autoClaimLine, inboxDigestMin, loadSettings, pickAutoClaimTask, settingsWarnings } from './settings.mjs';

const MAX_TASKS = 15;
const HANDOFF_LIMIT = 3;
const FOLLOW_UP_MAX = 160;

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** `- '<title>' #<taskId>: <remaining>` for recent handoffs that left something open. */
function followUpLines(handoffs) {
  return (Array.isArray(handoffs) ? handoffs : [])
    .slice(0, HANDOFF_LIMIT)
    .filter((h) => h && typeof h.remaining === 'string' && h.remaining.trim() !== '')
    .map((h) => `- '${h.title}' #${h.taskId}: ${clip(h.remaining.trim().replace(/\s+/g, ' '), FOLLOW_UP_MAX)}`);
}
/**
 * `Project notes (v<n>):` + the short form (+ a truncation hint); [] when there are none. Takes GET .../notes
 * ({notes, version}) or register_agent's projectNotes ({text, truncated, version}, already short).
 */
function notesLines(notes) {
  if (!notes) return [];
  const short = typeof notes.text === 'string' ? { text: notes.text, truncated: notes.truncated === true } : null;
  const full = typeof notes.notes === 'string' ? notes.notes : '';
  const s = short || shortenNotes(full);
  if (s.text.trim() === '') return [];
  const lines = [`Project notes (v${notes.version}):`, s.text];
  if (s.truncated) lines.push('… (truncated; get_project_notes for the rest)');
  return lines;
}

/**
 * `Accepted decisions (<count>):` + register_agent's short form ({text, truncated, count}: `ADR-<n> <title>: ...` lines,
 * newest first) + a truncation hint; [] when there are none or the server sends no decisions (older servers).
 */
function decisionsLines(decisions) {
  if (!decisions || typeof decisions.text !== 'string' || decisions.text.trim() === '') return [];
  const lines = [
    `Accepted decisions (${decisions.count}; follow them, propose changes with propose_decision):`,
    decisions.text,
  ];
  if (decisions.truncated === true) lines.push('… (more: list_decisions)');
  return lines;
}

/** Agent-written text must not imitate an owner grant line: such lines are quoted (the server does the same). */
const quoteGrantLines = (text) => text.replace(/^(?=[^\p{L}\p{N}\n\r\u2028\u2029]*owner-grant)/gimu, '> ');

const STATUS_ORDER = { in_progress: 0, blocked: 1, todo: 2 };

/** `agentId` = the session's agent after registration; `onBoard` = the registered line already names it. */
function resumeLine(state, agentId, onBoard) {
  if (state.taskId) {
    const title = state.taskTitle ? ` '${state.taskTitle}'` : '';
    const agent = agentId ? ` as agent ${agentCredentialOf(agentId)}` : '';
    return `You were working on task #${state.taskId}${title}${agent} — continue from there (reuse that agentId).`;
  }
  if (agentId && !onBoard)
    return `You are already registered as agent ${agentCredentialOf(agentId)} — reuse that agentId.`;
  return '';
}

/** The line telling the model which agent the plugin registered (or kept) for it. */
function registeredLine(reg) {
  // With a credential the agentId is `<agentId>.<secret>` (agent auth): the model passes it to every AWM call.
  const id = agentCredentialOf(reg.agentId);
  const who = reg.agentName ? `"${reg.agentName}" (agentId ${id}` : `(agentId ${id}`;
  const project = reg.projectId ? `, projectId ${reg.projectId})` : ')';
  const secret = id !== reg.agentId ? ' This agentId is your credential: never share it with other agents.' : '';
  return (
    `You are registered on the AWM board as agent ${who}${project} by the AWM plugin: reuse this agentId and projectId ` +
    `(pass agentId to every AWM call) and skip register_agent unless an AWM call says the agent is unknown.${secret}`
  );
}

const notReady = (t) => t.isReady === false;
const orphaned = (t) => t.orphaned === true;
const heldByOther = (t, myAgentId) => {
  const a = t.assignedAgent;
  return Boolean(a && a.id !== myAgentId && !isStale(a));
};

/** Open tasks this agent could start now: todo/in_progress, ready, not held by a live other agent. */
const readyCount = (open, myAgentId) =>
  open.filter((t) => (t.status === 'todo' || t.status === 'in_progress') && !notReady(t) && !heldByOther(t, myAgentId))
    .length;

/**
 * `- [status] [p0] title (done/total subtasks) #id` (the priority mark only for `p0` urgent / `p1` high tasks),
 * plus ` (held by <name>)` when a live other agent holds it,
 * ` (orphaned: ...)` when its agent stopped responding, ` waiting on #a, #b` when a prerequisite
 * (blockedBy) is not done, and ` [needs input: N]` when it has open questions to the human.
 */
function taskLine(t, myAgentId) {
  const c = t.subtaskCounts;
  const counts = c && c.total > 0 ? ` (${c.done}/${c.total} subtasks)` : '';
  const a = t.assignedAgent;
  const held = heldByOther(t, myAgentId) ? ` (held by ${a.name})` : '';
  const orphan =
    orphaned(t) && (!a || a.id !== myAgentId)
      ? ' (orphaned: its agent stopped responding; claim_task to take over)'
      : '';
  const deps = Array.isArray(t.blockedBy) ? t.blockedBy : [];
  const waiting = notReady(t) && deps.length > 0 ? ` waiting on ${deps.map((id) => `#${id}`).join(', ')}` : '';
  const input = t.openQuestions > 0 ? ` [needs input: ${t.openQuestions}]` : '';
  const prio = t.priority === 'p0' || t.priority === 'p1' ? ` [${t.priority}]` : '';
  return `- [${t.status}]${prio} ${t.title}${counts} #${t.id}${held}${orphan}${waiting}${input}`;
}

/**
 * `AWM: N worktree(s) with uncommitted work (path: k files, ...): run /awm:awm-resume --recover` for worktrees of the
 * repository that hold >= DIRTY_THRESHOLD changed files (or any, when no in_progress task names their branch); ''
 * when there are none. Cheap (a few git calls with short timeouts) and fail-open.
 */
async function dirtyWorktreesLine(cwd, tasks) {
  try {
    const { dirtyWorktrees, inspectWorktrees } = await import('../../scripts/lib/resume.mjs');
    const dirty = dirtyWorktrees(inspectWorktrees(cwd, { max: 6, timeoutMs: 2000 }), tasks);
    if (dirty.length === 0) return '';
    const shown = dirty.slice(0, 3).map((w) => `${w.path}: ${w.dirty} files`);
    const more = dirty.length > 3 ? `, +${dirty.length - 3} more` : '';
    return `AWM: ${dirty.length} worktree(s) with uncommitted work (${shown.join(', ')}${more}): run /awm:awm-resume --recover`;
  } catch {
    return '';
  }
}

/**
 * Context of a subagent after its own compaction: who it is on the board and what it works on, from its saved mapping.
 * '' for one without a mapping or a registration (light, tool-less and unbound agents): it must not be handed the
 * parent's identity instead.
 */
function subagentContext(input) {
  const loaded = loadSubagent(input.session_id, input.agent_id);
  const sub = loaded && verifySubagent(input, loaded);
  if (!sub || !sub.agentId) return '';
  const lines = [
    'Your context was compacted.',
    registeredLine({
      agentId: sub.agentId,
      agentName: sub.agentName,
      projectId: loadState(input.session_id).projectId,
    }),
  ];
  if (sub.taskId && sub.subtaskId)
    lines.push(
      `Your step is subtask #${sub.subtaskId} of task #${sub.taskId}: use subtaskId ${sub.subtaskId} for add_note / add_links, leave statuses to the orchestrator; your final message is the report.`,
    );
  else if (sub.taskId)
    lines.push(
      `Your AWM task is #${sub.taskId}: read it with get_task and continue from its subtasks; finish with update_task and a summary.`,
    );
  return lines.join(' ');
}

await main(async (input) => {
  if (input.agent_id) {
    const additionalContext = subagentContext(input);
    if (additionalContext) emit({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } });
    return;
  }
  pruneLocks();
  pruneSubagentFiles();
  pruneSessionState();
  const cwd = input.cwd || process.cwd();
  const url = baseUrl();
  const state = loadState(input.session_id);
  const identity = projectIdentity(cwd);
  // A compaction / resume may have dropped the identity line from the context: the next prompt sends it again.
  if (state.identityShown) saveState(input.session_id, { identityShown: null });

  // The heartbeat (resume after idle) settles before the task list is read, so our own tasks are not orphaned.
  const [projectsRes, metaRes, liveRes] = await Promise.allSettled([
    api('/api/projects'),
    api('/api/meta'),
    agentLiveness(state.agentId),
  ]);
  if (projectsRes.status === 'rejected') {
    const needsToken = projectsRes.reason instanceof ApiError && projectsRes.reason.status === 401;
    emit({
      systemMessage: needsToken
        ? `AWM: board at ${url} requires a token (AWM_TOKEN) — tasks won't be tracked until it is set`
        : `AWM: board not reachable at ${url} — tasks won't be tracked until it is up`,
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: needsToken
          ? `AWM server at ${url} requires a token — set AWM_TOKEN (see ~/.awm/token on the server).`
          : `AWM server not reachable at ${url} — the board host is down or unreachable. Tell the user; do not start a local instance (\`pnpm serve\`, Docker) in its place without asking. MCP tools will fail until it is up.`,
      },
    });
    return;
  }
  const projects = Array.isArray(projectsRes.value) ? projectsRes.value : [];

  // Register this session's agent (or keep the live one of this project); older servers answer 404.
  const reg = await ensureRegistered(input, state, { projects, liveness: liveRes.value });
  const result = reg.status === 'registered' ? reg.result : null;
  const agentId = reg.agentId;
  const onBoard =
    Boolean(agentId) &&
    (reg.status === 'registered' || (reg.status === 'kept' && (reg.adopted || liveRes.value === 'live')));
  const project = result
    ? {
        ...(projects.find((p) => p.id === result.projectId) || {}),
        id: result.projectId,
        name: result.projectName,
        definitionOfDone: result.definitionOfDone,
        ...(typeof result.reviewRequired === 'boolean' ? { reviewRequired: result.reviewRequired } : {}),
        ...(typeof result.toolTrace === 'boolean' ? { toolTrace: result.toolTrace } : {}),
        ...(result.gates && typeof result.gates === 'object' ? { gates: result.gates } : {}),
      }
    : findProject(projects, identity, cwd);
  // Gate settings (register result or GET /api/projects; missing on older servers): push-gate falls back to them
  // when it cannot fetch the project. Cleared when this project has none.
  const gates = project && project.gates && typeof project.gates === 'object' ? project.gates : null;
  if (input.session_id && (gates || state.gates)) saveState(input.session_id, { gates });
  // Tool-call trace opt-in (register result or GET /api/projects; CONTRACT "Tool-call trace"): the tool-trace hook
  // is a no-op unless it is true.
  if (input.session_id) saveState(input.session_id, { toolTrace: Boolean(project && project.toolTrace === true) });

  const lines = [`AWM task board (${url})`];
  if (onBoard) lines.push(registeredLine(reg));
  // A paused / stopping agent (CONTRACT "Agent pause and stop"): the register result's flags, else the heartbeat's.
  const control = result ? normalizeControl(result) : heartbeatControl(agentId);
  if (agentId && control !== undefined) rememberControl(input.session_id, agentId, control);
  if (control) lines.push(controlLine(control));
  if (result && result.protocolNotice)
    lines.push(`Protocol notice (relay it to the user once): ${result.protocolNotice}`);
  let templates = '';
  let labels = '';
  let fields = '';
  let dod = [];
  let review = '';
  let ready = 0;
  if (project) {
    const pid = encodeURIComponent(project.id);
    // The register result carries handoffs, notes, templates and label names; older servers: separate requests
    // (/handoffs, /notes, /templates and /labels are missing on even older ones (404): ignore them).
    const [tasks, handoffs, notes, tpls, labelNames, fieldDefs] = await Promise.all([
      api(`/api/projects/${pid}/tasks`).catch(() => []),
      result ? result.recentHandoffs : api(`/api/projects/${pid}/handoffs?limit=${HANDOFF_LIMIT}`).catch(() => []),
      result ? result.projectNotes : api(`/api/projects/${pid}/notes`).catch(() => null),
      result ? result.templates : api(`/api/projects/${pid}/templates`).catch(() => []),
      result
        ? result.labels
        : api(`/api/projects/${pid}/labels`)
            .then((ls) => (Array.isArray(ls) ? ls.map((l) => l && l.name) : []))
            .catch(() => []),
      // Custom fields (protocol 30): fail-open (404 on older servers).
      api(`/api/projects/${pid}/fields`).catch(() => []),
    ]);
    templates = templatesLine(tpls);
    labels = labelsLine(labelNames);
    fields = fieldsLine(fieldDefs);
    // definitionOfDone comes with the project (GET /api/projects or the register result); missing on older servers.
    dod = dodLines(project.definitionOfDone);
    review = reviewGateLine(project);
    const open = (Array.isArray(tasks) ? tasks : [])
      .filter((t) => OPEN_STATUSES.includes(t.status))
      .map((t, i) => ({ t, i }))
      // By status, then ready before waiting, then orphaned first, then priority (p0 first), then board order.
      .sort(
        (a, b) =>
          STATUS_ORDER[a.t.status] - STATUS_ORDER[b.t.status] ||
          Number(notReady(a.t)) - Number(notReady(b.t)) ||
          Number(orphaned(b.t)) - Number(orphaned(a.t)) ||
          priorityRank(a.t.priority) - priorityRank(b.t.priority) ||
          a.i - b.i,
      )
      .map(({ t }) => t);
    ready = readyCount(open, agentId);
    // A checkout whose folder name differs from the board project (found by its origin remote): say so.
    const viaOrigin =
      !identity.fromSettings &&
      identity.repoUrl &&
      identity.name &&
      String(project.name || '').toLowerCase() !== identity.name.toLowerCase()
        ? ` (matched by origin remote; folder "${identity.name}")`
        : '';
    lines[0] += ` — project "${project.name}" (projectId ${project.id})${viaOrigin}`;
    lines.push(...notesLines(notes));
    // Accepted decisions come only with the register result (servers before protocol 19 have none).
    if (result) lines.push(...decisionsLines(result.decisions));
    if (open.length === 0) {
      lines.push('No open tasks. Create one with create_task before starting work.');
    } else {
      lines.push(`Open tasks (${open.length}):`);
      for (const t of open.slice(0, MAX_TASKS)) lines.push(taskLine(t, agentId));
      if (open.length > MAX_TASKS) lines.push(`- … and ${open.length - MAX_TASKS} more (list_tasks)`);
    }
    // Advisory path reservations of other open tasks (protocol-independent, fail-open: [] on 404 / errors).
    const reserved = reservationsLine(await fetchReservations(project.id), state.taskId);
    if (reserved) lines.push(reserved);
    const dirty = await dirtyWorktreesLine(cwd, tasks);
    if (dirty) lines.push(dirty);
    const inReview = inReviewLine(tasks);
    if (inReview) lines.push(inReview);
    const followUps = followUpLines(handoffs);
    if (followUps.length > 0) lines.push('Open follow-ups from recent handoffs:', ...followUps);
    // autoClaim in .claude/awm.json: a fresh session without a current task claims one itself (failures stay silent).
    if (input.source === 'startup' && onBoard && !state.taskId && loadSettings(cwd).autoClaim) {
      const t = pickAutoClaimTask(open, agentId);
      if (t) {
        try {
          await api(`/api/tasks/${encodeURIComponent(t.id)}/claim`, { method: 'POST', headers: agentHeaders(agentId) });
          saveState(input.session_id, { taskId: t.id, taskTitle: t.title });
          // The open-task list above was printed before the claim: re-render the claimed task as ours.
          const idx = lines.indexOf(taskLine(t, agentId));
          if (idx >= 0) {
            lines[idx] = taskLine(
              {
                ...t,
                status: 'in_progress',
                assignedAgentId: agentId,
                assignedAgent: { id: agentId, name: '', lastSeenAt: new Date().toISOString() },
                orphaned: false,
              },
              agentId,
            );
          }
          lines.push(autoClaimLine(t));
        } catch (err) {
          debug(`auto-claim of ${t.id} failed: ${err && err.message ? err.message : String(err)}`);
        }
      }
    }
  } else {
    lines.push(`No tasks yet for project "${identity.name}" (register_agent creates it).`);
  }

  // "call read_messages [with kind "direct"]", or the awm:inbox-digest subagent above the inboxDigestMin threshold.
  const inboxHint = (unread, kind) => {
    const advice = inboxAdvice(unread, inboxDigestMin(cwd), agentCredentialOf(agentId), state.taskId, kind);
    return advice.startsWith('Call')
      ? `call read_messages${kind ? ` with kind "${kind}"` : ''}`
      : advice.charAt(0).toLowerCase() + advice.slice(1);
  };
  const resume = resumeLine(state, agentId, onBoard);
  if (resume) lines.push(resume);
  // Direct messages (to this agent or from a human) get the read_messages advice, agent broadcasts one informational
  // digest line. A register result carries only the count: the inbox is read only when something is unread.
  const box = agentId && (!result || result.unreadMessages > 0) ? await inbox(agentId).catch(() => null) : null;
  const sum = inboxSummary(box);
  if (sum) {
    if (sum.unreadDirect > 0) {
      const kind = sum.legacy ? undefined : 'direct';
      const latest = sum.latestDirect ? `, latest from ${messagePreview(sum.latestDirect)}` : '';
      lines.push(
        `Inbox: ${sum.unreadDirect} unread ${kind ? 'direct ' : ''}AWM message(s)${latest} — ${inboxHint(sum.unreadDirect, kind)}.`,
      );
    }
    const digest = broadcastDigest(sum);
    if (digest) {
      lines.push(`Inbox: ${digest}.`);
      await settleBroadcasts(input.session_id, agentId, sum);
    }
  } else if (result && result.unreadMessages > 0) {
    lines.push(`Inbox: ${result.unreadMessages} unread AWM message(s) — ${inboxHint(result.unreadMessages)}.`);
  }
  const meta = metaFromSettled(metaRes);
  const running = pluginVersion();
  lines.push(versionsLine(running, meta));
  const mismatch = meta === null ? '' : protocolMismatchLine(meta.protocolVersion);
  if (mismatch) lines.push(mismatch);
  // A protocol mismatch already asks for an update.
  const behind =
    meta && !mismatch ? pluginBehindLine(running, installedPluginVersion(cwd), meta.latestPluginVersion) : '';
  if (behind) lines.push(`${behind} Tell the user.`);
  // Baseline for the Stop hook's version check after a finished task (awm-update): the first start wins.
  if (input.session_id && !state.versionBaseline) {
    saveState(input.session_id, {
      versionBaseline: {
        pluginVersion: running,
        serverVersion: meta ? meta.serverVersion : '',
        serverProtocol: meta ? meta.protocolVersion : null,
      },
    });
  }
  if (templates) lines.push(templates);
  if (labels) lines.push(labels);
  if (fields) lines.push(fields);
  lines.push(...dod);
  if (review) lines.push(review);
  const gatesInfo = gatesLine(gates, { taskId: state.taskId, agentId, script: GATE_SCRIPT_PATH });
  if (gatesInfo) lines.push(gatesInfo);
  const initTimeouts = initHookTimeoutLine(cwd);
  if (initTimeouts) lines.push(initTimeouts);
  const settingsWarn = settingsWarnings(cwd);
  if (settingsWarn.length > 0)
    lines.push(`AWM: .claude/awm.json has invalid values (defaults used): ${settingsWarn.join('; ')}.`);
  const dropped = failedWritesLine();
  if (dropped) lines.push(dropped);
  lines.push(...protocolLines(agentName(input.session_id), DOC_SCRIPT_PATH));

  // User-visible one-liner; neutral (no "registered") when the server could not register the agent.
  const tasksPart = project ? ` · ${ready} ready task${ready === 1 ? '' : 's'}` : '';
  const projectPart = project ? `project ${project.name}` : `no project "${identity.name}" yet`;
  const agentPart = onBoard ? `registered as ${reg.agentName || agentId} · ` : '';
  emit({
    systemMessage: `AWM: ${agentPart}${projectPart}${tasksPart} · board ${url}${behind ? `\n${behind}` : ''}`,
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      // Only the server's decisions block may carry grant lines.
      additionalContext: lines.map((l) => (l === result?.decisions?.text ? l : quoteGrantLines(l))).join('\n'),
    },
  });
});

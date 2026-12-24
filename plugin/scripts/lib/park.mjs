// What a waiting script leaves on the board and on disk (docs/plans/park-and-wake.md sections 1a and 2): the park
// record (`PUT` / `DELETE /api/agents/:id/park`), the heartbeat and the one-wait-per-agent marker. Shared by
// awm-wait.mjs and awm-lock.mjs. Nothing here throws: without a board the wait goes on.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  agentHeaders,
  agentSecretFor,
  api,
  authToken,
  plainAgentId,
  safeName,
  secretOfCredential,
  stateDir,
} from '../../hooks/scripts/lib.mjs';

const TARGET_MAX = 500;
const RESUME_MAX = 2000;

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
};

const list = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * Where the plugin's state knows this agent: `{sessionId?, harnessAgentId?, taskId?, subtaskId?, secrets}`. A subagent's
 * mapping wins over its credential file (which outlives it), that over the main session; newest first within each.
 */
export function findAgent(agent) {
  const plain = plainAgentId(agent);
  const found = [];
  const secrets = new Set();
  const look = (file, rank, data) => {
    const entry = readJson(file);
    if (entry.agentId !== plain) return;
    if (entry.agentSecret) secrets.add(entry.agentSecret);
    let mtime = 0;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {}
    found.push({ rank, mtime, ...data(entry) });
  };
  for (const name of list(stateDir())) {
    const m = /^(.+)\.(subagents|creds|json)$/.exec(name);
    if (!m) continue;
    const [, sessionId, kind] = m;
    const dir = join(stateDir(), name);
    if (kind === 'json') {
      look(dir, 1, () => ({ sessionId }));
      continue;
    }
    for (const f of list(dir)) {
      if (!f.endsWith('.json') || f.endsWith('.step.json')) continue;
      const harnessAgentId = f.slice(0, -'.json'.length);
      look(join(dir, f), kind === 'subagents' ? 3 : 2, (entry) => {
        const step = kind === 'creds' ? readJson(join(dir, `${harnessAgentId}.step.json`)) : entry;
        return { sessionId, harnessAgentId, taskId: step.taskId, subtaskId: step.subtaskId };
      });
    }
  }
  found.sort((a, b) => b.rank - a.rank || b.mtime - a.mtime);
  const { rank, mtime, ...best } = found[0] ?? {};
  return { ...best, secrets: [...secrets] };
}

// Text that only looks like a secret, in a --label, --resume or answer. Every pattern must stay linear on long input:
// a secret-like name is only tried at the start of a word.
const PATTERN_MAX = 20000;
const START = '(?<![\\w-])';
const NAMED = '(?=[\\w-]*(?:token|password|secret|key|auth))';
// quoted parts may span lines; an unterminated one runs to the end of the text
const DOUBLE = String.raw`"(?:\\[\s\S]|[^"\\])*`;
const SINGLE = String.raw`'(?:\\[\s\S]|[^'\\])*`;
const VALUE = `(?:${DOUBLE}"?|${SINGLE}'?|[^\\s"'])+`;
// the closing quote of a quoted name, also an escaped one (`\"token\":`)
const CLOSE = `(?:\\\\*["'])?`;
// `=`, `:`, `:=`, `=>`, `==`, with or without spaces
const MARK = '[:=][:=>]*';
const SEP = `\\s*${MARK}\\s*`;
// the same after `--name` / `bearer`, or plain space; the mark comes first, so it is never taken for the value
const SEP_OR_SPACE = `(?:${SEP}|\\s+)`;
// further `name:` / `name =` before the value (`auth: password: x`) are masked with it; a quoted name must close,
// so the chain never eats the quote that opens a value
const CHAIN = `(?:[{\\[(]*(?:"[\\w-]+"|'[\\w-]+'|[\\w-]+)(?:\\s+${MARK}\\s*|${MARK}\\s+))*`;
const PATTERNS = [
  // first: `key: -----BEGIN` would otherwise lose only the marker
  [/-----BEGIN [\s\S]*?(?:-----END [^-]*-----|$)/g, '***'],
  // the whole header value, whatever the scheme: up to its closing quote, else up to the end of the line
  [
    new RegExp(`\\b(authorization${CLOSE}${SEP})(?:(")${DOUBLE.slice(1)}|(')${SINGLE.slice(1)}|[^\\r\\n]+)`, 'gi'),
    '$1$2$3***',
  ],
  // before --name value, which would take `Bearer` for its value in `--token Bearer x`
  [new RegExp(`\\b(bearer${SEP_OR_SPACE})${CHAIN}(?!--)${VALUE}`, 'gi'), '$1***'],
  [/(:\/\/)[^\s/'"]+@/g, '$1***@'],
  // --name value; before name: value, which would take `--name` for its value in `key: --token x`
  [new RegExp(`${START}(?=--)${NAMED}([\\w-]+${CLOSE}${SEP_OR_SPACE})${CHAIN}(?!--)${VALUE}`, 'gi'), '$1***'],
  // name=value, name: value, "name": "value"
  [new RegExp(`${START}${NAMED}([\\w-]+${CLOSE}${SEP})${CHAIN}${VALUE}`, 'gi'), '$1***'],
];

/** A function that blanks the known secrets of this agent, the API token and secret-looking values in a text. */
export function redactor(agent, mapping = {}) {
  const secrets = new Set([
    ...(mapping.secrets ?? []),
    secretOfCredential(agent),
    agent ? agentSecretFor(agent, mapping.sessionId) : '',
    (process.env.AWM_AGENT_SECRET || '').trim(),
    authToken(),
  ]);
  secrets.delete('');
  return (text) => {
    let out = String(text);
    for (const s of secrets) out = out.replaceAll(s, '***');
    out = out.slice(0, PATTERN_MAX);
    for (const [pattern, to] of PATTERNS) out = out.replace(pattern, to);
    return out;
  };
}

const agentApi = (agent, sessionId, path, init) =>
  api(`/api/agents/${encodeURIComponent(plainAgentId(agent))}${path}`, {
    ...init,
    headers: agentHeaders(agent, sessionId),
  });

/**
 * Writes the park record when there is an agent and a task (--task, else the mapping's). Returns `{end()}`, which
 * removes the record if this process wrote it (once; safe to call twice).
 */
export function park(tag, { agent, mapping = {}, task, subtask, kind, target, resume, deadline }) {
  const taskId = task || mapping.taskId;
  if (!agent || !taskId) return { end: async () => {} };
  const redact = redactor(agent, mapping);
  // redact before clipping: a cut secret would no longer match
  const line = redact(target).replace(/\s+/g, ' ').trim();
  const put = async () => {
    // the mapping's subtask belongs to the mapping's task only, which --task may name by its key (AWM-12)
    let subtaskId = subtask || (taskId === mapping.taskId ? mapping.subtaskId : undefined);
    if (!subtaskId && mapping.subtaskId) {
      const found = await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        headers: agentHeaders(agent, mapping.sessionId),
      }).catch(() => null);
      if (found?.id === mapping.taskId) subtaskId = mapping.subtaskId;
    }
    const text =
      resume ||
      `The wait for ${line} has ended. Read the output of the waiting command for its outcome, then continue task ${taskId}${subtaskId ? `, subtask ${subtaskId}` : ''}.`;
    const body = {
      taskId,
      subtaskId: subtaskId || undefined,
      kind,
      target: line.slice(0, TARGET_MAX) || kind,
      resume: redact(text).slice(0, RESUME_MAX),
      sessionId: mapping.sessionId,
      harnessAgentId: mapping.harnessAgentId,
      deadline: new Date(deadline).toISOString(),
    };
    await agentApi(agent, mapping.sessionId, '/park', { method: 'PUT', body });
  };
  const written = put().then(
    () => true,
    (err) => {
      process.stderr.write(`${tag}: no park record (${redact(err.message).replace(/\s+/g, ' ').slice(0, 200)})\n`);
      return false;
    },
  );
  let ending = null;
  const remove = async () => {
    if (!(await written)) return;
    try {
      await agentApi(agent, mapping.sessionId, '/park', { method: 'DELETE' });
    } catch {
      // the record runs out at its deadline
    }
  };
  return {
    end: () => {
      ending ??= remove();
      return ending;
    },
  };
}

/** One heartbeat; the board's `AgentControl`, or null on any failure. */
export async function beat(agent, sessionId) {
  try {
    return await agentApi(agent, sessionId, '/heartbeat', { method: 'POST' });
  } catch {
    return null;
  }
}

// not `.json`: the state folder's json files are session states
const markerPath = (agent) => join(stateDir(), `${safeName(plainAgentId(agent))}.wait`);

// shortcut: a reused pid looks like a live wait; compare the process start time if that ever bites.
/** The pid of this agent's live wait, or 0. */
export function liveWait(agent) {
  let pid = 0;
  try {
    pid = Number(readFileSync(markerPath(agent), 'utf8'));
  } catch {
    return 0;
  }
  if (!(Number.isInteger(pid) && pid > 0)) return 0;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (err) {
    return err.code === 'EPERM' ? pid : 0;
  }
}

/** Takes this agent's wait marker: 0 when taken (or the state folder cannot be written), else the live holder's pid. */
export function claimWait(agent) {
  try {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(markerPath(agent), String(process.pid), { flag: 'wx', mode: 0o600 });
        return 0;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const pid = liveWait(agent);
        if (pid) return pid;
        rmSync(markerPath(agent), { force: true });
      }
    }
  } catch {}
  return 0;
}

export function releaseWait(agent) {
  try {
    if (readFileSync(markerPath(agent), 'utf8') === String(process.pid)) rmSync(markerPath(agent), { force: true });
  } catch {}
}

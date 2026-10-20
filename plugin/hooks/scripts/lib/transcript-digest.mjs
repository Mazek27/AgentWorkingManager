// Turn digest for the Stop hook: what happened in the transcript lines since the last Stop (read only).
// Pure: `digest(lines)` takes the JSONL lines (from readTurn in lib.mjs) and never throws. Only `type`,
// `isSidechain`, `timestamp` and `message.content[].type/name/input` are used; any other shape is skipped.
import { isGitCommit } from '../lib.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const TODO_TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate']);
const AWM_TOOL_RE = /^mcp__(?:plugin_awm_)?awm__(.+)$/;

/**
 * `{ toolCalls, edits, bashCommits, awmCalls, todoWrites, uncommittedEdits, since }` for the main-session
 * assistant lines (sidechain lines skipped): tool calls counted, files edited (Edit / Write / MultiEdit
 * `file_path`, NotebookEdit `notebook_path`; unique, in order), `git commit` Bash calls, AWM MCP tool names
 * (bare), TodoWrite / TaskCreate / TaskUpdate calls, the files edited after the last commit, and the first
 * timestamp. Unparseable lines and unknown shapes are ignored.
 */
export function digest(lines) {
  const d = { toolCalls: 0, edits: [], bashCommits: 0, awmCalls: [], todoWrites: 0, uncommittedEdits: [], since: null };
  const add = (list, v) => {
    if (!list.includes(v)) list.push(v);
  };
  for (const line of Array.isArray(lines) ? lines : []) {
    if (typeof line !== 'string' || !line.includes('tool_use')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || entry.type !== 'assistant' || entry.isSidechain === true) continue;
    const content = entry.message && Array.isArray(entry.message.content) ? entry.message.content : [];
    for (const block of content) {
      if (!block || block.type !== 'tool_use' || typeof block.name !== 'string') continue;
      if (d.since === null && typeof entry.timestamp === 'string') d.since = entry.timestamp;
      d.toolCalls++;
      const input = block.input && typeof block.input === 'object' ? block.input : {};
      const awm = AWM_TOOL_RE.exec(block.name);
      if (awm) add(d.awmCalls, awm[1]);
      else if (TODO_TOOLS.has(block.name)) d.todoWrites++;
      else if (EDIT_TOOLS.has(block.name)) {
        const file = input.file_path || input.notebook_path;
        if (typeof file === 'string' && file) {
          add(d.edits, file);
          add(d.uncommittedEdits, file);
        }
      } else if (block.name === 'Bash' && isGitCommit(input.command)) {
        d.bashCommits++;
        d.uncommittedEdits = [];
      }
    }
  }
  return d;
}

/** `a.ts, b.ts (+2 more)`: up to `max` files, shown relative to `cwd` when under it. */
export function fileList(files, cwd = '', max = 5) {
  const root = String(cwd || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const shown = files.slice(0, max).map((f) => {
    const p = String(f).replace(/\\/g, '/');
    return root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p;
  });
  return shown.join(', ') + (files.length > max ? ` (+${files.length - max} more)` : '');
}

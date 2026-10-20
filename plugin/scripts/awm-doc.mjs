#!/usr/bin/env node
// Uploads a local Markdown file to an AWM task: as a document (default; the same name stores a new version) or,
// with `--as note`, as one note entry. Not a hook: no stdin, not fail-open, not listed in hooks.json.
// Exit 0 = done (one JSON line on stdout), 1 = bad usage or file (nothing sent), 2 = server or network error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token, agent header) with the hooks.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { agentHeaders, api, baseUrl } from '../hooks/scripts/lib.mjs';

/** Copy of DOCUMENT_MAX_BYTES in @awm/shared (keep in sync). */
const DOCUMENT_MAX_BYTES = 262_144;
/** Copy of the AddNoteInput.text max in @awm/shared (keep in sync). */
const NOTE_MAX_CHARS = 20_000;
const TIMEOUT_MS = 10_000;
const FLAGS = new Set(['agent', 'task', 'subtask', 'file', 'name', 'as', 'awm-url']);
const USAGE =
  'usage: node awm-doc.mjs --agent <agentId> --task <taskId> [--subtask <id>] --file <path.md> [--name <name.md>] [--as note] [--awm-url <url>]';

class UsageError extends Error {}

/** `--flag value` and `--flag=value` pairs of FLAGS; anything else is a usage error. */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(argv[i]);
    if (!m || !FLAGS.has(m[1])) throw new UsageError(`unknown argument ${argv[i]}`);
    const value = m[2] ?? argv[++i];
    if (value === undefined || value === '') throw new UsageError(`--${m[1]} needs a value`);
    out[m[1]] = value;
  }
  return out;
}

/** The file as UTF-8 text without a leading BOM; UsageError for a missing, binary (NUL byte) or empty file. */
function readText(file) {
  let buf;
  try {
    buf = readFileSync(file);
  } catch (err) {
    throw new UsageError(`cannot read ${file}: ${err && err.code ? err.code : String(err)}`);
  }
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    throw new UsageError(`${file} is a UTF-16 file: save it as UTF-8`);
  }
  if (buf.includes(0)) throw new UsageError(`${file} is not a text file (NUL byte)`);
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  if (text.trim() === '') throw new UsageError(`${file} is empty`);
  return text;
}

async function run(argv) {
  const args = parseArgs(argv);
  const agentId = args.agent || process.env.AWM_AGENT_ID || '';
  if (!agentId) throw new UsageError('--agent (or AWM_AGENT_ID) is required: your agentId from register_agent');
  if (!args.task) throw new UsageError('--task is required');
  if (!args.file) throw new UsageError('--file is required');
  if (args.as !== undefined && args.as !== 'note') throw new UsageError('--as accepts only "note"');
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];
  const text = readText(args.file);
  const task = encodeURIComponent(args.task);
  const headers = agentHeaders(agentId);
  const subtask = args.subtask ? { subtaskId: args.subtask } : {};

  if (args.as === 'note') {
    if (text.length > NOTE_MAX_CHARS) {
      throw new UsageError(
        `${args.file} has ${text.length} chars; a note takes at most ${NOTE_MAX_CHARS} (attach it as a document instead)`,
      );
    }
    const detail = await api(`/api/tasks/${task}/notes`, {
      method: 'POST',
      headers,
      body: { text, ...subtask },
      timeoutMs: TIMEOUT_MS,
    });
    const entries = detail && Array.isArray(detail.noteEntries) ? detail.noteEntries : [];
    const entry = [...entries].reverse().find((e) => e && e.body === text);
    return { entryId: entry ? entry.id : null };
  }

  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > DOCUMENT_MAX_BYTES)
    throw new UsageError(`${args.file} is ${bytes} bytes; a document takes at most ${DOCUMENT_MAX_BYTES}`);
  const name = args.name || basename(args.file);
  const meta = await api(`/api/tasks/${task}/documents`, {
    method: 'POST',
    headers,
    body: { name, content: text, ...subtask },
    timeoutMs: TIMEOUT_MS,
  });
  return { documentId: meta.id, name: meta.name, version: meta.version, unchanged: meta.unchanged === true };
}

try {
  const result = await run(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (err) {
  const msg = err && err.message ? err.message : String(err);
  if (err instanceof UsageError) {
    process.stderr.write(`awm-doc: ${msg}\n${USAGE}\n`);
    process.exitCode = 1;
  } else {
    process.stderr.write(`awm-doc: ${msg} (AWM at ${baseUrl()})\n`);
    process.exitCode = 2;
  }
}

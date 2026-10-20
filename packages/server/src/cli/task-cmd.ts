import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import {
  type ClaimTaskResult,
  EXPORT_SCOPES,
  type ExportScope,
  IMPORT_FIELDS,
  IMPORT_SOURCES,
  type ImportField,
  type ImportOptions,
  type ImportRequest,
  type ImportResult,
  type ImportSource,
  type ProjectWithCounts,
  type RemoteImportRequest,
  type RemoteImportResult,
  STATUSES,
  type Status,
  type TaskDetail,
  type TaskWithCounts,
} from '@awm/shared';
import { type Api, type CliContext, CliError, type CommonOptions, createApi } from './client.js';
import { agentLabel, DEFAULT_COLUMNS, shortId, taskDetailText, taskLine } from './format.js';
import { resolveProject, resolveTask } from './resolve.js';

/**
 * `awm task list|show|claim|release|done|note|import`: a pure REST client. Handlers write through `ctx` and throw
 * `CliError` on failure; they never call `process.exit` (see `runCliCommand`).
 */

const OPEN_STATUSES: Status[] = ['todo', 'in_progress', 'blocked'];

interface Session {
  api: Api;
  project: () => Promise<ProjectWithCounts>;
}

function session(ctx: CliContext, opts: CommonOptions): Session {
  const api = createApi(ctx, opts);
  let cached: Promise<ProjectWithCounts> | undefined;
  return { api, project: () => (cached ??= resolveProject(ctx, api, opts.project)) };
}

const quoted = (task: { id: string; title: string }) => `${shortId(task.id)} "${task.title}"`;

export interface ListOptions extends CommonOptions {
  status?: string;
  all?: boolean;
  json?: boolean;
}

/** Open tasks by default; `--status` passes through (comma list allowed); `--all` = every status (not archived). */
export async function taskList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const { api, project } = session(ctx, opts);
  const p = await project();
  const status = opts.status ?? (opts.all ? undefined : OPEN_STATUSES.join(','));
  const query = status ? `?status=${encodeURIComponent(status)}` : '';
  const tasks = await api.call<TaskWithCounts[]>({ path: `/api/projects/${p.id}/tasks${query}` });
  if (opts.json) {
    ctx.stdout(`${JSON.stringify(tasks, null, 2)}\n`);
    return;
  }
  if (tasks.length === 0) {
    ctx.stdout(opts.status || opts.all ? `No tasks in ${p.name}.\n` : 'No open tasks.\n');
    return;
  }
  const columns = ctx.columns ?? DEFAULT_COLUMNS;
  const agentWidth = Math.min(24, Math.max(...tasks.map((t) => agentLabel(t).length)));
  const lines = [
    `project ${p.name} (${tasks.length} task${tasks.length === 1 ? '' : 's'})`,
    ...tasks.map((t) => taskLine(t, columns, agentWidth)),
  ];
  ctx.stdout(`${lines.join('\n')}\n`);
}

export async function taskShow(ctx: CliContext, ref: string, opts: CommonOptions & { json?: boolean }): Promise<void> {
  const { api, project } = session(ctx, opts);
  const found = await resolveTask(api, ref, project);
  const task = 'subtasks' in found ? found : await api.call<TaskDetail>({ path: `/api/tasks/${found.id}` });
  ctx.stdout(opts.json ? `${JSON.stringify(task, null, 2)}\n` : taskDetailText(task));
}

/**
 * With an agent id: `POST /api/tasks/:id/claim` (assigns, atomic, claim rules apply). Without one (a human):
 * a plain status change to `in_progress` that leaves the assignee alone; refuses `done` / `blocked` / `in_review` like the
 * server (a task in review is approved with `awm task done` or sent back in the UI).
 */
export async function taskClaim(ctx: CliContext, ref: string, opts: CommonOptions): Promise<void> {
  const { api, project } = session(ctx, opts);
  const task = await resolveTask(api, ref, project);
  if (api.agentId) {
    const claimed = await api.call<ClaimTaskResult>({ method: 'POST', path: `/api/tasks/${task.id}/claim` });
    ctx.stdout(`claimed ${quoted(claimed)}\n`);
    if (claimed.wipWarning) ctx.stdout(`${claimed.wipWarning}\n`);
    return;
  }
  if (task.status === 'done') throw new CliError('Task is done');
  if (task.status === 'blocked') throw new CliError('Task is blocked; set it to todo or in_progress first');
  if (task.status === 'in_review') {
    throw new CliError('Task is in review: approve it with "awm task done" or send it back in the AWM UI');
  }
  const started = await api.call<TaskDetail>({
    method: 'PATCH',
    path: `/api/tasks/${task.id}`,
    body: { status: 'in_progress' },
  });
  const who = started.assignedAgent ? `assigned to ${started.assignedAgent.name}` : 'unassigned';
  ctx.stdout(`started ${quoted(started)} (${who}; set AWM_AGENT_ID to claim as an agent)\n`);
}

export async function taskRelease(
  ctx: CliContext,
  ref: string,
  opts: CommonOptions & { note?: string },
): Promise<void> {
  const { api, project } = session(ctx, opts);
  if (!api.agentId) {
    throw new CliError('release needs an agent id (--agent / AWM_AGENT_ID); to unassign as a human use the web UI', 2);
  }
  const task = await resolveTask(api, ref, project);
  const body = opts.note ? { note: opts.note } : {};
  const released = await api.call<TaskDetail>({ method: 'POST', path: `/api/tasks/${task.id}/release`, body });
  ctx.stdout(`released ${shortId(released.id)} (${released.status})\n`);
}

/**
 * Note first (so a failed status change does not lose it), then `status: done`. Already done -> no writes.
 * Open subtasks only warn (CONTRACT "Status rules": done is allowed with open subtasks).
 */
export async function taskDone(ctx: CliContext, ref: string, opts: CommonOptions & { note?: string }): Promise<void> {
  const { api, project } = session(ctx, opts);
  const task = await resolveTask(api, ref, project);
  if (task.status === 'done') {
    ctx.stdout(`already done ${shortId(task.id)}\n`);
    return;
  }
  if (opts.note) await api.call({ method: 'POST', path: `/api/tasks/${task.id}/notes`, body: { text: opts.note } });
  const done = await api.call<TaskDetail>({ method: 'PATCH', path: `/api/tasks/${task.id}`, body: { status: 'done' } });
  ctx.stdout(`done ${quoted(done)}\n`);
  const open = done.subtaskCounts.total - done.subtaskCounts.done;
  if (open > 0) ctx.stderr(`warning: ${open} subtask${open === 1 ? '' : 's'} still open\n`);
}

/** Adds a note entry to the task (or with `--subtask` to one of its subtasks); `-` reads the text from stdin. */
export async function taskNote(
  ctx: CliContext,
  ref: string,
  text: string,
  opts: CommonOptions & { subtask?: string },
): Promise<void> {
  const body = text === '-' ? await ctx.readStdin() : text;
  const trimmed = body.replace(/\s+$/, '');
  if (!trimmed.trim()) throw new CliError('Note text is empty', 2);
  const { api, project } = session(ctx, opts);
  const task = await resolveTask(api, ref, project);
  await api.call({
    method: 'POST',
    path: `/api/tasks/${task.id}/notes`,
    body: { text: trimmed, ...(opts.subtask ? { subtaskId: opts.subtask } : {}) },
  });
  ctx.stdout(`noted ${shortId(task.id)}${opts.subtask ? ` (subtask ${shortId(opts.subtask)})` : ''}\n`);
}

export interface ImportCliOptions extends CommonOptions {
  /** `awm-json`, `csv` or `trello` (default: inferred from the extension and content). */
  format?: string;
  /** `"Column=field,..."`: a CSV header -> import field (the detected mapping otherwise). */
  map?: string;
  /** `"Doing=in_progress,..."`: a file status value -> AWM status. */
  statusMap?: string;
  delimiter?: string;
  dryRun?: boolean;
  skipDuplicates?: boolean;
  /** Keep the file's created / completed times (`ImportOptions.preserveTimestamps`). */
  preserveTimestamps?: boolean;
  /** Assign open tasks to the project's agents by name (`ImportOptions.mapAssignees`). */
  mapAssignees?: boolean;
}

export interface MigrateCliOptions extends CommonOptions {
  /** The remote AWM's token (else env `AWM_REMOTE_TOKEN`); `--token` stays the local server's. */
  remoteToken?: string;
  dryRun?: boolean;
  skipDuplicates?: boolean;
  preserveTimestamps?: boolean;
  mapAssignees?: boolean;
  /** `--scope all|open|done` of the remote export (default all). */
  scope?: string;
  /** `--no-archived` -> false (default true: archived done tasks included). */
  archived?: boolean;
  /** `--no-documents` -> false (default true: task documents included). */
  documents?: boolean;
}

const ISSUE_LINES = 10;

/** `.json` with `"cards"` = Trello, with the `awm-export` format marker = AWM JSON; everything else is CSV. */
export function inferImportSource(fileName: string, content: string): ImportSource {
  const head = content.slice(0, 200_000);
  const isJson = /\.json$/i.test(fileName) || /^\s*[{[]/.test(head);
  if (!isJson) return 'csv';
  if (/"cards"\s*:/.test(head)) return 'trello';
  return 'awm-json';
}

/** `A=b,C=d` -> pairs; the last `=` of an item splits (a header may contain `=`), items are trimmed, empty ones skipped. */
function parsePairs(flag: string, text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const item of text.split(',')) {
    if (item.trim() === '') continue;
    const at = item.lastIndexOf('=');
    const key = at < 0 ? '' : item.slice(0, at).trim();
    const value = at < 0 ? '' : item.slice(at + 1).trim();
    if (!key || !value) throw new CliError(`${flag}: expected "name=value,..." (got "${item.trim()}")`, 2);
    out.push([key, value]);
  }
  return out;
}

const isImportField = (f: string): boolean =>
  (IMPORT_FIELDS as readonly string[]).includes(f) || /^field:.{1,100}$/.test(f);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function previewText(r: ImportResult, project: string): string {
  const c = r.counts;
  const lines: string[] = [];
  const preset = r.detected ? ` (${r.detected.preset})` : '';
  lines.push(
    `preview ${r.source}${preset} into ${project}: ${plural(c.rows, 'row')}, ${plural(c.tasks, 'task')}, ${plural(c.subtasks, 'subtask')}${c.skipped ? `, ${c.skipped} skipped` : ''}`,
  );
  const byStatus = Object.entries(c.byStatus).filter(([, n]) => n > 0);
  if (byStatus.length > 0) lines.push(`  status: ${byStatus.map(([k, n]) => `${k} ${n}`).join(', ')}`);
  if (c.labelsNew.length > 0) lines.push(`  new labels: ${c.labelsNew.map((l) => l.name).join(', ')}`);
  if (c.milestonesNew.length > 0) lines.push(`  new milestones: ${c.milestonesNew.join(', ')}`);
  if (c.duplicateTitles > 0)
    lines.push(`  titles that already exist: ${c.duplicateTitles} (--skip-duplicates leaves them out)`);
  if (c.assigneesMapped) lines.push(`  assigned by name: ${plural(c.assigneesMapped, 'task')}`);
  const issues = (label: string, items: ImportResult['warnings'], total: number) => {
    if (total === 0) return;
    lines.push(`  ${label} (${total}):`);
    const shown = items.slice(0, ISSUE_LINES);
    for (const w of shown) lines.push(`    ${w.row === undefined ? '' : `row ${w.row}: `}${w.message}`);
    if (total > shown.length) lines.push(`    ... and ${total - shown.length} more`);
  };
  issues('warnings', r.warnings, r.warningCount);
  issues('errors', r.errors, r.errorCount);
  return `${lines.join('\n')}\n`;
}

/**
 * `awm task import <file>`: `POST /api/projects/:id/import` (CONTRACT "Export and import"). Always previews first
 * (`dryRun: true`); with `--dry-run` that is all, otherwise the file is imported when the preview has no errors.
 * `--map` resolves CSV headers against the preview's detected columns. Exit 1 when the file has errors.
 */
export async function taskImport(ctx: CliContext, file: string, opts: ImportCliOptions): Promise<void> {
  if (opts.format !== undefined && !(IMPORT_SOURCES as readonly string[]).includes(opts.format)) {
    throw new CliError(`--format must be one of ${IMPORT_SOURCES.join(', ')}`, 2);
  }
  let delimiter: ',' | ';' | '\t' | undefined;
  if (opts.delimiter !== undefined) {
    const d = opts.delimiter === 'tab' || opts.delimiter === '\\t' ? '\t' : opts.delimiter;
    if (d !== ',' && d !== ';' && d !== '\t') throw new CliError('--delimiter must be ",", ";" or "tab"', 2);
    delimiter = d;
  }
  const statusPairs = opts.statusMap ? parsePairs('--status-map', opts.statusMap) : [];
  for (const [, v] of statusPairs) {
    if (!(STATUSES as readonly string[]).includes(v))
      throw new CliError(`--status-map: "${v}" is not a status (${STATUSES.join(', ')})`, 2);
  }
  const mapPairs = opts.map ? parsePairs('--map', opts.map) : [];
  for (const [, v] of mapPairs) {
    if (v !== 'ignore' && !isImportField(v))
      throw new CliError(`--map: "${v}" is not an import field (${IMPORT_FIELDS.join(', ')}, field:<name>, ignore)`, 2);
  }

  let content: string;
  try {
    content = readFileSync(resolvePath(ctx.cwd, file), 'utf8');
  } catch (err) {
    throw new CliError(`Cannot read ${file}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`, 2);
  }
  const source: ImportSource = (opts.format as ImportSource | undefined) ?? inferImportSource(file, content);
  if (mapPairs.length > 0 && source !== 'csv') throw new CliError('--map applies to CSV files only', 2);

  const { api, project } = session(ctx, opts);
  const p = await project();
  const options: ImportOptions = {
    fileName: file.split(/[\\/]/).pop() ?? file,
    ...(delimiter ? { delimiter } : {}),
    ...(statusPairs.length > 0 ? { statusMap: Object.fromEntries(statusPairs) as Record<string, Status> } : {}),
    ...migrationOptions(opts),
  };
  const post = (dryRun: boolean) =>
    api.call<ImportResult>({
      method: 'POST',
      path: `/api/projects/${p.id}/import`,
      body: { source, content, dryRun, options } satisfies ImportRequest,
    });

  if (mapPairs.length > 0) {
    // Column indexes come from a first preview with the detected mapping; --map then overrides by header name.
    const columns = (await post(true)).columns ?? [];
    const wanted = new Map(mapPairs.map(([h, f]) => [h.toLowerCase(), f]));
    for (const [header] of mapPairs) {
      if (!columns.some((c) => c.header.toLowerCase() === header.toLowerCase())) {
        throw new CliError(`--map: no column "${header}" (columns: ${columns.map((c) => c.header).join(', ')})`, 2);
      }
    }
    options.columns = columns.map((c) => {
      const f = wanted.get(c.header.toLowerCase());
      return f === undefined ? c.field : f === 'ignore' ? null : (f as ImportField);
    });
  }

  const preview = await post(true);
  ctx.stdout(previewText(preview, p.name));
  if (!preview.ok) throw new CliError(`Nothing imported: the file has ${plural(preview.errorCount, 'error')}`);
  if (opts.dryRun) {
    ctx.stdout('dry run: nothing written\n');
    return;
  }
  const created = (await post(false)).created;
  if (!created) throw new CliError('The server did not report what was created');
  ctx.stdout(
    `imported ${plural(created.tasks, 'task')}, ${plural(created.subtasks, 'subtask')} into ${p.name} (${plural(created.labels, 'new label')}, ${plural(created.milestones, 'new milestone')})\n`,
  );
}

/** The import options shared by `task import` and `task migrate`. */
const migrationOptions = (
  opts: Pick<MigrateCliOptions, 'skipDuplicates' | 'preserveTimestamps' | 'mapAssignees'>,
): ImportOptions => ({
  ...(opts.skipDuplicates ? { skipDuplicateTitles: true } : {}),
  ...(opts.preserveTimestamps ? { preserveTimestamps: true } : {}),
  ...(opts.mapAssignees ? { mapAssignees: true } : {}),
});

/**
 * `awm task migrate <url> <project>`: `POST /api/projects/:id/import/remote` (CONTRACT "Export and import" ->
 * "Remote import"). The local server pulls the remote project's export and imports it into the current project:
 * a preview first (`dryRun: true`), then, unless `--dry-run`, the real run when the preview has no errors.
 * The remote token comes from `--remote-token`, else env `AWM_REMOTE_TOKEN`. Exit 1 on errors.
 */
export async function taskMigrate(
  ctx: CliContext,
  url: string,
  remoteProject: string,
  opts: MigrateCliOptions,
): Promise<void> {
  if (opts.scope !== undefined && !(EXPORT_SCOPES as readonly string[]).includes(opts.scope)) {
    throw new CliError(`--scope must be one of ${EXPORT_SCOPES.join(', ')}`, 2);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CliError(`Not a URL: ${url} (expected the remote AWM's address, e.g. http://192.168.1.20:4000)`, 2);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new CliError('The remote URL must be http or https', 2);
  const remoteToken = (opts.remoteToken ?? ctx.env.AWM_REMOTE_TOKEN ?? '').trim();

  const { api, project } = session(ctx, opts);
  const p = await project();
  const body = (dryRun: boolean): RemoteImportRequest => ({
    url,
    ...(remoteToken ? { token: remoteToken } : {}),
    project: remoteProject,
    dryRun,
    options: migrationOptions(opts),
    ...(opts.scope ? { scope: opts.scope as ExportScope } : {}),
    ...(opts.archived === false ? { includeArchived: false } : {}),
    ...(opts.documents === false ? { documents: false } : {}),
  });
  const post = (dryRun: boolean) =>
    api.call<RemoteImportResult>({ method: 'POST', path: `/api/projects/${p.id}/import/remote`, body: body(dryRun) });

  const preview = await post(true);
  ctx.stdout(`pulled "${preview.remote.project.name}" (${preview.remote.project.id}) from ${preview.remote.url}\n`);
  ctx.stdout(previewText(preview, p.name));
  if (!preview.ok) throw new CliError(`Nothing imported: the remote export has ${plural(preview.errorCount, 'error')}`);
  if (opts.dryRun) {
    ctx.stdout('dry run: nothing written\n');
    return;
  }
  const created = (await post(false)).created;
  if (!created) throw new CliError('The server did not report what was created');
  ctx.stdout(
    `migrated ${plural(created.tasks, 'task')}, ${plural(created.subtasks, 'subtask')} into ${p.name} (${plural(created.labels, 'new label')}, ${plural(created.milestones, 'new milestone')})\n`,
  );
}

/** Runs a handler and maps the outcome to an exit code (0 ok, CliError's code, 1 for anything unexpected). */
export async function runCliCommand(ctx: CliContext, fn: () => Promise<void>): Promise<number> {
  try {
    await fn();
    return 0;
  } catch (err) {
    if (err instanceof CliError) {
      ctx.stderr(`${err.message}\n`);
      return err.exitCode;
    }
    ctx.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

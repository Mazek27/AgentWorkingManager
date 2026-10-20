import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { type ExportFormat, ExportQuery, type ExportTaskFormat, ExportTasksQuery } from '@awm/shared';
import { z } from 'zod';
import { openDb } from '../db/index.js';
import { cliBus } from '../event-relay.js';
import { renderChangelogMarkdown } from '../services/changelog-markdown.js';
import { createServices } from '../services/index.js';

export interface ExportOptions {
  /** Project name (case-insensitive) or id; optional when the database has exactly one project. */
  project?: string;
  /** Default `md`. */
  format?: string;
  since?: string;
  until?: string;
  subtasks?: boolean;
  /** Default true. */
  archived?: boolean;
  /** Write here instead of returning only. */
  out?: string;
  dbPath: string;
}

export interface ExportResult {
  /** The rendered changelog (Markdown, or JSON with a trailing newline). */
  output: string;
  format: ExportFormat;
  projectName: string;
  total: number;
  /** Set when `out` was given. */
  outPath?: string;
}

/** User-facing CLI error (printed without a stack, exit code 1). */
export class ExportError extends Error {}

type ExportServices = ReturnType<typeof createServices>;

/** The project named by `wanted` (name case-insensitive, or id), or the only one when omitted. */
function resolveProject(s: ExportServices, wanted: string | undefined) {
  const projects = s.projects.list();
  if (wanted === undefined) {
    if (projects.length !== 1) {
      const names = projects.map((p) => p.name).join(', ');
      throw new ExportError(
        projects.length === 0 ? 'No projects in the database.' : `Several projects; pass one of: ${names}`,
      );
    }
    return projects[0]!;
  }
  const lower = wanted.toLowerCase();
  const project = projects.find((p) => p.id === wanted) ?? projects.find((p) => p.name.toLowerCase() === lower);
  if (!project) {
    const names = projects.map((p) => p.name).join(', ') || '(none)';
    throw new ExportError(`Project not found: ${wanted} (available: ${names})`);
  }
  return project;
}

/**
 * `awm export`: reads the database directly (no running server needed) and renders the project's changelog.
 * Never creates a database: a missing file is an error.
 */
export async function runExport(opts: ExportOptions): Promise<ExportResult> {
  const parsed = ExportQuery.safeParse({ format: opts.format ?? 'md', since: opts.since, until: opts.until });
  if (!parsed.success) throw new ExportError(z.prettifyError(parsed.error));
  const { format, since, until } = parsed.data;

  if (opts.dbPath !== ':memory:' && !existsSync(opts.dbPath)) {
    throw new ExportError(`Database not found: ${opts.dbPath} (use --db or AWM_DB_PATH)`);
  }
  const { sqlite, db } = openDb(opts.dbPath);
  let output: string;
  let projectName: string;
  let total: number;
  try {
    const s = createServices(db, cliBus(sqlite));
    const project = resolveProject(s, opts.project);
    const changelog = s.changelog.build(project.id, {
      since,
      until,
      includeSubtasks: opts.subtasks ?? false,
      includeArchived: opts.archived ?? true,
    });
    output = format === 'md' ? renderChangelogMarkdown(changelog) : `${JSON.stringify(changelog, null, 2)}\n`;
    projectName = changelog.project.name;
    total = changelog.total;
  } finally {
    sqlite.close();
  }

  if (opts.out) await writeFile(opts.out, output, 'utf8');
  return { output, format, projectName, total, ...(opts.out ? { outPath: opts.out } : {}) };
}

export interface FullExportOptions {
  project?: string;
  /** `json` (default) or `csv`. */
  format?: string;
  /** `all` (default), `open` or `done`. */
  scope?: string;
  /** Default true. */
  archived?: boolean;
  /** Include the latest version of each task document. */
  documents?: boolean;
  /** Write here instead of returning only. */
  out?: string;
  dbPath: string;
}

export interface FullExportResult {
  /** The whole export text (JSON with a trailing newline, or CSV). */
  output: string;
  format: ExportTaskFormat;
  projectName: string;
  tasks: number;
  subtasks: number;
  outPath?: string;
}

/** `awm export --all`: the full task export (CONTRACT "Export and import") straight from the database. */
export async function runFullExport(opts: FullExportOptions): Promise<FullExportResult> {
  const parsed = ExportTasksQuery.safeParse({
    format: opts.format,
    scope: opts.scope,
    includeArchived: opts.archived === undefined ? undefined : String(opts.archived),
    documents: opts.documents === undefined ? undefined : String(opts.documents),
  });
  if (!parsed.success) throw new ExportError(z.prettifyError(parsed.error));
  const { format, scope, includeArchived, documents } = parsed.data;

  if (opts.dbPath !== ':memory:' && !existsSync(opts.dbPath)) {
    throw new ExportError(`Database not found: ${opts.dbPath} (use --db or AWM_DB_PATH)`);
  }
  const { sqlite, db } = openDb(opts.dbPath);
  let output: string;
  let projectName: string;
  let counts: { tasks: number; subtasks: number };
  try {
    const s = createServices(db, cliBus(sqlite));
    const project = resolveProject(s, opts.project);
    const exportOpts = { scope, includeArchived, documents };
    const resolved = s.projectExport.refs(project.id, exportOpts);
    output = [...s.projectExport.chunks(project.id, format, exportOpts, resolved)].join('');
    projectName = resolved.project.name;
    counts = resolved.counts;
  } finally {
    sqlite.close();
  }
  if (opts.out) await writeFile(opts.out, output, 'utf8');
  return {
    output,
    format,
    projectName,
    tasks: counts.tasks,
    subtasks: counts.subtasks,
    ...(opts.out ? { outPath: opts.out } : {}),
  };
}

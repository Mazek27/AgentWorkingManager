import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { ExportQuery, type ExportFormat } from '@awm/shared';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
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
    const s = createServices(db, new EventBus());
    const projects = s.projects.list();
    let project: (typeof projects)[number] | undefined;
    if (opts.project === undefined) {
      if (projects.length !== 1) {
        const names = projects.map((p) => p.name).join(', ');
        throw new ExportError(
          projects.length === 0 ? 'No projects in the database.' : `Several projects; pass one of: ${names}`,
        );
      }
      project = projects[0];
    } else {
      const wanted = opts.project.toLowerCase();
      project = projects.find((p) => p.id === opts.project) ?? projects.find((p) => p.name.toLowerCase() === wanted);
      if (!project) {
        const names = projects.map((p) => p.name).join(', ') || '(none)';
        throw new ExportError(`Project not found: ${opts.project} (available: ${names})`);
      }
    }
    const changelog = s.changelog.build(project!.id, {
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

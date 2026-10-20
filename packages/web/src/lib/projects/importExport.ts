import type { ExportScope, ExportTaskFormat, ImportField, ImportPreset, ImportResult, ImportSource } from '@awm/shared';
import { fileSlug } from '@/lib/activity/changelog';
import { countLabel } from '@/lib/format';

// Pure helpers of the Settings "Data" section: export file names / query, import source detection, labels.

export interface TasksExportOptions {
  format: ExportTaskFormat;
  scope: ExportScope;
  includeArchived: boolean;
  documents: boolean;
}

export const DEFAULT_EXPORT_OPTIONS: TasksExportOptions = {
  format: 'json',
  scope: 'all',
  includeArchived: true,
  documents: false,
};

/** `?format=..&scope=..&includeArchived=..&documents=..` of `GET /api/projects/:id/export/tasks`. */
export function exportQuery(o: TasksExportOptions): string {
  const q = new URLSearchParams({
    format: o.format,
    scope: o.scope,
    includeArchived: String(o.includeArchived),
    documents: String(o.documents),
  });
  return `?${q.toString()}`;
}

/** Download name: `<project slug>-tasks-<YYYY-MM-DD>.<json|csv>` (`tasks-...` if the slug is empty). */
export function exportFileName(projectName: string, format: ExportTaskFormat, now: Date = new Date()): string {
  const slug = fileSlug(projectName);
  return `${slug ? `${slug}-` : ''}tasks-${now.toISOString().slice(0, 10)}.${format}`;
}

/** File name from a `Content-Disposition` header (`filename="x.json"`), or null. */
export function fileNameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1]!.trim().replace(/^"|"$/g, '')) || null;
    } catch {
      // fall through to the plain form
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1]!.trim() || null : null;
}

/** Import source of a file: Trello board JSON (`cards`), an AWM export (`format: "awm-export"`), else CSV. */
export function detectSource(fileName: string, text: string): ImportSource {
  if (text.trimStart().startsWith('{') || /\.json$/i.test(fileName)) {
    try {
      const data: unknown = JSON.parse(text);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const obj = data as Record<string, unknown>;
        if (obj.format === 'awm-export') return 'awm-json';
        if (Array.isArray(obj.cards)) return 'trello';
      }
    } catch {
      // not JSON: treat as CSV
    }
  }
  return 'csv';
}

export const IMPORT_SOURCE_LABELS: Record<ImportSource, string> = {
  'awm-json': 'AWM JSON',
  csv: 'CSV',
  trello: 'Trello JSON',
};

export const IMPORT_PRESET_LABELS: Record<ImportPreset, string> = {
  awm: 'AWM',
  jira: 'Jira',
  asana: 'Asana',
  'trello-csv': 'Trello CSV',
  generic: 'Generic CSV',
};

const FIELD_LABELS: Record<string, string> = {
  title: 'Title',
  description: 'Description',
  status: 'Status',
  priority: 'Priority',
  estimate: 'Estimate',
  labels: 'Labels',
  milestone: 'Milestone',
  blocked_by: 'Blocked by',
  ref: 'Row reference',
  archived: 'Archived',
  notes: 'Notes',
  subtasks: 'Subtasks',
  external_ref: 'External reference',
  created_at: 'Created at',
  parent: 'Parent task',
  due_date: 'Due date',
  sprint: 'Sprint',
  criteria: 'Acceptance criteria',
  key: 'Task key',
};

/** Select label of a mappable field (`field:Team` -> `Custom field: Team`). */
export function importFieldLabel(field: ImportField): string {
  if (field.startsWith('field:')) return `Custom field: ${field.slice('field:'.length)}`;
  return FIELD_LABELS[field] ?? field;
}

/** "42 tasks, 5 subtasks, 3 new labels, 1 new milestone" for a preview or a finished import. */
export function describeCounts(result: Pick<ImportResult, 'counts' | 'created'>): string {
  const c = result.counts;
  const parts = [countLabel(c.tasks, 'task')];
  if (c.subtasks > 0) parts.push(countLabel(c.subtasks, 'subtask'));
  const labels = result.created?.labels ?? c.labelsNew.length;
  const milestones = result.created?.milestones ?? c.milestonesNew.length;
  if (labels > 0) parts.push(countLabel(labels, 'new label'));
  if (milestones > 0) parts.push(countLabel(milestones, 'new milestone'));
  if (c.blockedByEdges > 0) parts.push(countLabel(c.blockedByEdges, 'dependency', 'dependencies'));
  if (c.parentLinks) parts.push(countLabel(c.parentLinks, 'parent link'));
  if (c.relationEdges) parts.push(countLabel(c.relationEdges, 'relation'));
  return parts.join(', ');
}

/** `counts.assigneesMapped` of a preview ("will be") or a real run ("was" / "were"). */
export function assigneesText(n: number, dryRun: boolean): string {
  const verb = dryRun ? 'will be' : n === 1 ? 'was' : 'were';
  return `${countLabel(n, 'open task')} ${verb} assigned to the agent with the same name.`;
}

/** The warning count line under a finished import: "1 warning was reported", "3 warnings were reported". */
export function warningsText(n: number): string {
  return `${countLabel(n, 'warning')} ${n === 1 ? 'was' : 'were'} reported during the import.`;
}

/** The first `cap` issues and how many more there are in `total` ("and N more"). */
export function capIssues<T>(items: readonly T[], total: number, cap = 10): { shown: T[]; more: number } {
  const shown = items.slice(0, cap);
  return { shown, more: Math.max(0, total - shown.length) };
}

/** `Row 12: message` / the bare message. */
export const issueText = (i: { row?: number; message: string }): string =>
  i.row === undefined ? i.message : `Row ${i.row}: ${i.message}`;

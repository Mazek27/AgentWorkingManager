import { useState } from 'react';
import { Link } from 'react-router';
import type { Project } from '@awm/shared';
import { useProjects, useTrash } from '../../api/queries';
import { exportCountsText } from '../../lib/settings';
import { btn } from '../../lib/ui';
import { ExportModal } from '../ExportModal';
import { SettingsSection } from './SettingsSection';

/** The List tab showing archived tasks too (`?archived=1`, see `lib/taskFilters.ts`). */
export const archivedTasksHref = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/list?archived=1`;
/** The List tab's trash view (`?trash=1`, see `lib/trash.ts`). */
export const trashHref = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/list?trash=1`;

/**
 * "Export and trash" section of the Settings tab: the changelog export (`ExportModal`) and the archived / trash
 * counts (`archivedCount` of `GET /api/projects`, `GET /api/projects/:id/trash`) with links into the List tab.
 */
export function ExportSection({ project }: { project: Project }) {
  const projects = useProjects();
  const trash = useTrash(project.id);
  const [exportOpen, setExportOpen] = useState(false);
  const archived = projects.data?.find((p) => p.id === project.id)?.archivedCount ?? 0;
  const inTrash = { tasks: trash.data?.tasks.length ?? 0, subtasks: trash.data?.subtasks.length ?? 0 };

  return (
    <SettingsSection id="export" title="Export and trash">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-fg-body">Changelog of the done tasks as Markdown</span>
        <button type="button" className={btn} onClick={() => setExportOpen(true)}>
          Export changelog
        </button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider pt-3">
        <span className="text-fg-body" aria-busy={projects.isPending || trash.isPending}>
          {exportCountsText(archived, inTrash)}
        </span>
        <span className="flex flex-wrap gap-2">
          <Link to={archivedTasksHref(project.id)} className={btn} title="List tab with archived tasks shown">
            Show archived
          </Link>
          <Link to={trashHref(project.id)} className={btn} title="Deleted tasks and subtasks; restore them from there">
            Open trash
          </Link>
        </span>
      </div>
      <ExportModal projectId={project.id} projectName={project.name} open={exportOpen} onClose={() => setExportOpen(false)} />
    </SettingsSection>
  );
}

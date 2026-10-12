import { Link } from 'react-router';
import type { Project } from '@awm/shared';
import { useProjects, useTrash } from '@/api/queries';
import { useDisclosure } from '@/hooks/useDisclosure';
import { archivedTasksHref, trashHref } from '@/lib/nav/hrefs';
import { exportCountsText } from '@/lib/projects/settings';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { ExportModal } from '@/components/settings/ExportModal';

/**
 * "Export and trash" section of the Settings tab: the changelog export (`ExportModal`) and the archived / trash
 * counts (`archivedCount` of `GET /api/projects`, `GET /api/projects/:id/trash`) with links into the List tab.
 */
export function ExportSection({ project }: { project: Project }) {
  const projects = useProjects();
  const trash = useTrash(project.id);
  const exportDialog = useDisclosure();
  const archived = projects.data?.find((p) => p.id === project.id)?.archivedCount ?? 0;
  const inTrash = { tasks: trash.data?.tasks.length ?? 0, subtasks: trash.data?.subtasks.length ?? 0 };

  return (
    <SectionCard id="export" title="Export and trash">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-fg-body">Changelog of the done tasks as Markdown</span>
        <Button onClick={exportDialog.onOpen}>Export changelog</Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider pt-3">
        <span className="text-fg-body" aria-busy={projects.isPending || trash.isPending}>
          {exportCountsText(archived, inTrash)}
        </span>
        <span className="flex flex-wrap gap-2">
          <Tip content="List tab with archived tasks shown">
            <Button asChild>
              <Link to={archivedTasksHref(project.id)}>Show archived</Link>
            </Button>
          </Tip>
          <Tip content="Deleted tasks and subtasks; restore them from there">
            <Button asChild>
              <Link to={trashHref(project.id)}>Open trash</Link>
            </Button>
          </Tip>
        </span>
      </div>
      <ExportModal projectId={project.id} projectName={project.name} {...exportDialog.dialogProps} />
    </SectionCard>
  );
}

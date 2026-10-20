import { EXPORT_SCOPES, EXPORT_TASK_FORMATS, type ExportScope, type ExportTaskFormat, type Project } from '@awm/shared';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { downloadTasksExport, useProjectCounts } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { ExportModal } from '@/components/settings/ExportModal';
import { ImportDialog } from '@/components/settings/ImportDialog';
import { RemoteImportCard } from '@/components/settings/RemoteImportCard';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import { Label } from '@/components/ui/Label';
import { Select } from '@/components/ui/Select';
import { Tip } from '@/components/ui/Tooltip';
import { useDisclosure } from '@/hooks/useDisclosure';
import { archivedTasksHref, trashHref } from '@/lib/nav/hrefs';
import { DEFAULT_EXPORT_OPTIONS, type TasksExportOptions } from '@/lib/projects/importExport';
import { exportCountsText } from '@/lib/projects/settings';

const FORMAT_OPTIONS = EXPORT_TASK_FORMATS.map((f) => ({ value: f, label: f === 'json' ? 'JSON' : 'CSV' }));
const SCOPE_LABELS: Record<ExportScope, string> = { all: 'All tasks', open: 'Open tasks', done: 'Done tasks' };
const SCOPE_OPTIONS = EXPORT_SCOPES.map((s) => ({ value: s, label: SCOPE_LABELS[s] }));

/**
 * "Data" section of the Settings tab (anchors `#data`, `#export`, `#import-remote`): the full task export (JSON / CSV),
 * the task import dialog, the "Import from another AWM" card, the changelog export (`ExportModal`) and the archived / trash counts with links into the List tab.
 */
export function DataSection({ project }: { project: Project }) {
  const counts = useProjectCounts(project.id);
  const changelogDialog = useDisclosure();
  const importDialog = useDisclosure();
  const [opts, setOpts] = useState<TasksExportOptions>(DEFAULT_EXPORT_OPTIONS);
  const exportTasks = useMutation({
    mutationFn: (o: TasksExportOptions) => downloadTasksExport(project.id, project.name, o),
  });
  const archived = counts.data?.archived ?? 0;
  const inTrash = counts.data?.trash ?? { tasks: 0, subtasks: 0 };
  const set = (patch: Partial<TasksExportOptions>) => setOpts((o) => ({ ...o, ...patch }));

  return (
    <div id="data" className="flex scroll-mt-5 flex-col gap-4">
      <SectionCard id="export" title="Data">
        <div className="flex flex-col gap-2">
          <span className="font-medium">Export all tasks</span>
          <span className="text-[13px] text-muted">
            Every task with its subtasks, notes, labels, milestone and dependencies. JSON restores everything; CSV opens
            in a spreadsheet.
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <Select
              aria-label="Export format"
              value={opts.format}
              options={FORMAT_OPTIONS}
              onValueChange={(format: ExportTaskFormat) => set({ format })}
            />
            <Select
              aria-label="Export scope"
              value={opts.scope}
              options={SCOPE_OPTIONS}
              onValueChange={(scope: ExportScope) => set({ scope })}
            />
            <Label variant="inline">
              <Checkbox
                checked={opts.includeArchived}
                onCheckedChange={(v) => set({ includeArchived: v === true })}
                aria-label="Include archived tasks"
              />
              Include archived
            </Label>
            <Label variant="inline">
              <Checkbox
                checked={opts.documents}
                onCheckedChange={(v) => set({ documents: v === true })}
                aria-label="Include task documents"
              />
              Include documents
            </Label>
            <Button onClick={() => exportTasks.mutate(opts)} disabled={exportTasks.isPending}>
              {exportTasks.isPending ? 'Preparing...' : 'Download'}
            </Button>
          </div>
          <MutationError error={exportTasks.error} prefix="Could not export: " />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider pt-3">
          <span className="text-fg-body">Import tasks from an AWM export, Trello, Jira, Asana or any CSV</span>
          <Button onClick={importDialog.onOpen}>Import tasks</Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider pt-3">
          <span className="text-fg-body">Changelog of the done tasks as Markdown</span>
          <Button onClick={changelogDialog.onOpen}>Export changelog</Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider pt-3">
          <span className="text-fg-body" aria-busy={counts.isPending}>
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
        <ExportModal projectId={project.id} projectName={project.name} {...changelogDialog.dialogProps} />
        <ImportDialog projectId={project.id} {...importDialog.dialogProps} />
      </SectionCard>
      <RemoteImportCard projectId={project.id} />
    </div>
  );
}

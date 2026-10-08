import { useState } from 'react';
import { useGithubStatus, useProjectQuestions } from '../../api/queries';
import { ArchiveDoneDialog } from '../../components/ArchiveDoneDialog';
import { BoardFilters } from '../../components/BoardFilters';
import { EmptyState, Loading } from '../../components/EmptyState';
import { ExportModal } from '../../components/ExportModal';
import { GithubImportModal } from '../../components/GithubImportModal';
import { KanbanBoard } from '../../components/KanbanBoard';
import { MilestonesModal } from '../../components/MilestonesModal';
import { QuestionsBanner } from '../../components/QuestionsBanner';
import { useProjectLayout } from '../../components/shell/ProjectLayout';
import { MilestoneNamesContext } from '../../components/TaskCard';
import { TemplatesModal } from '../../components/TemplatesModal';
import { TrashList } from '../../components/TrashList';
import { useProjectTasks } from '../../hooks/useProjectTasks';
import { btn, mutedText } from '../../lib/ui';

/**
 * The Board tab (`/projects/:id`, spec 3.1): search + agent filter in the tab bar (more filters behind a
 * disclosure), the single-line questions banner, then the kanban columns. Hotkeys, URL filters, the trash view
 * and the keyboard selection come from `useProjectTasks`; the "New task" modal from the project layout.
 */
export function BoardPage() {
  const { project, agents, openNewTask } = useProjectLayout();
  const projectId = project.id;
  const pt = useProjectTasks({ projectId, view: 'board', openNewTask });
  const { filtered, visible, counts, filtersActive, reorderable, trash } = pt;
  const questions = useProjectQuestions(projectId, 'open');
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [milestonesOpen, setMilestonesOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const githubStatus = useGithubStatus();
  const milestoneCount = pt.milestones.data?.length ?? 0;

  // Project tools (Export / Templates / Milestones / GitHub import) move to the Settings tab in UI-A T11.
  const tools = (
    <>
      <button
        type="button"
        className={btn}
        onClick={() => setExportOpen(true)}
        title="Changelog of the done tasks (Markdown preview, copy, download)"
      >
        Export
      </button>
      <button type="button" className={btn} onClick={() => setTemplatesOpen(true)}>
        Templates
      </button>
      <button type="button" className={btn} onClick={() => setMilestonesOpen(true)} title="Group tasks into milestones">
        Milestones{milestoneCount > 0 ? ` (${milestoneCount})` : ''}
      </button>
      {githubStatus.data?.enabled !== false && (
        <button
          type="button"
          className={btn}
          onClick={() => setGithubOpen(true)}
          title="Import issues of the project's GitHub repository as tasks"
        >
          Import from GitHub
        </button>
      )}
    </>
  );

  return (
    <MilestoneNamesContext.Provider value={pt.milestoneNames}>
      <div className="flex flex-col gap-[18px]">
        <BoardFilters
          filters={pt.filters}
          counts={counts}
          agents={agents}
          milestones={pt.milestones.data ?? []}
          onChange={pt.changeFilters}
          trash={{ count: trash.count, open: trash.open, onToggle: trash.toggle }}
          tools={tools}
        />

        {!trash.open && <QuestionsBanner questions={questions.data ?? []} taskIndex={pt.taskIndex} />}

        {trash.open ? (
          <div>
            {trash.query.isPending && <Loading />}
            {trash.query.error && <EmptyState title="Could not load the trash" description={trash.query.error.message} />}
            {trash.query.data && <TrashList projectId={projectId} trash={trash.query.data} />}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {filtered.isPending && <Loading />}
            {filtered.error && <EmptyState title="Could not load tasks" description={filtered.error.message} />}
            {filtered.data && filtersActive && (
              <p className={`text-xs ${mutedText}`} aria-live="polite">
                {visible.length} of {counts.all} task{counts.all === 1 ? '' : 's'}
              </p>
            )}
            {filtered.data && visible.length === 0 && filtersActive && (
              <EmptyState title="No tasks match these filters">
                <button type="button" className={btn} onClick={pt.clearFilters}>
                  Clear filters
                </button>
              </EmptyState>
            )}
            {!reorderable && visible.length > 1 && (
              <p className={`text-xs ${mutedText}`}>
                Clear the filters{pt.filters.archived ? ' and hide archived tasks' : ''} to move cards.
              </p>
            )}
            {filtered.data && (visible.length > 0 || !filtersActive) && (
              <div className={filtered.isPlaceholderData ? 'opacity-60' : ''}>
                <KanbanBoard
                  projectId={projectId}
                  tasks={visible}
                  taskIndex={pt.taskIndex}
                  disabled={!reorderable}
                  selectedId={pt.selection.selectedId}
                  archivable={pt.archivableCount}
                  onArchive={() => setConfirmArchive(true)}
                />
              </div>
            )}
          </div>
        )}

        <TemplatesModal projectId={projectId} open={templatesOpen} onClose={() => setTemplatesOpen(false)} />
        <MilestonesModal
          projectId={projectId}
          open={milestonesOpen}
          onClose={() => setMilestonesOpen(false)}
          onShowTasks={(id) => {
            if (trash.open) trash.toggle();
            pt.changeFilters({ milestone: id });
          }}
        />
        <GithubImportModal project={project} open={githubOpen} onClose={() => setGithubOpen(false)} />
        <ExportModal projectId={projectId} projectName={project.name} open={exportOpen} onClose={() => setExportOpen(false)} />
        <ArchiveDoneDialog
          projectId={projectId}
          count={pt.archivableCount}
          open={confirmArchive}
          onClose={() => setConfirmArchive(false)}
        />
      </div>
    </MilestoneNamesContext.Provider>
  );
}

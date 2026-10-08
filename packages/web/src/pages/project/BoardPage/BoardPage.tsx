import { useState } from 'react';
import { useProjectQuestions } from '@/api/queries';
import { ArchiveDoneDialog } from '@/components/tasks/ArchiveDoneDialog';
import { BoardFilters } from '@/components/board/BoardFilters';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { KanbanBoard } from '@/components/board/KanbanBoard';
import { QuestionsBanner } from '@/components/questions/QuestionsBanner';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { MilestoneNamesContext } from '@/components/tasks/TaskChips';
import { TrashList } from '@/components/tasks/TrashList';
import { useProjectTasks } from '@/hooks/useProjectTasks';
import { btn, mutedText } from '@/lib/ui';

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

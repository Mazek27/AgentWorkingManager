import { useProjectQuestions } from '@/api/queries';
import { BoardFilters } from '@/components/board/BoardFilters';
import { KanbanBoard } from '@/components/board/KanbanBoard';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { QuestionsBanner } from '@/components/questions/QuestionsBanner';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { ArchiveDoneDialog } from '@/components/tasks/ArchiveDoneDialog';
import { FilteredSummary } from '@/components/tasks/FilteredSummary';
import { MilestoneNamesContext } from '@/components/tasks/TaskChips';
import { TrashView } from '@/components/tasks/TrashView';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useProjectTasks } from '@/hooks/useProjectTasks';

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
  const archive = useDisclosure();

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
            <TrashView projectId={projectId} query={trash.query} />
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {filtered.isPending && <Loading />}
            {filtered.error && <EmptyState title="Could not load tasks" description={filtered.error.message} />}
            {filtered.data && (
              <FilteredSummary active={filtersActive} shown={visible.length} total={counts.all} onClear={pt.clearFilters} />
            )}
            {!reorderable && visible.length > 1 && (
              <p className="text-xs text-muted">
                Clear the filters{pt.filters.archived ? ' and hide archived tasks' : ''} to move cards.
              </p>
            )}
            {filtered.data && (visible.length > 0 || !filtersActive) && (
              <div className={filtered.isPlaceholderData ? 'opacity-60' : undefined}>
                <KanbanBoard
                  projectId={projectId}
                  tasks={visible}
                  taskIndex={pt.taskIndex}
                  disabled={!reorderable}
                  selectedId={pt.selection.selectedId}
                  archivable={pt.archivableCount}
                  onArchive={archive.onOpen}
                />
              </div>
            )}
          </div>
        )}

        <ArchiveDoneDialog projectId={projectId} count={pt.archivableCount} {...archive.dialogProps} />
      </div>
    </MilestoneNamesContext.Provider>
  );
}

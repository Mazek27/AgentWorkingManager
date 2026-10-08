import { useState } from 'react';
import { useGithubStatus, useMoveTask, useProjectActivity, useProjectQuestions } from '../api/queries';
import { ActivityTimeline } from '../components/ActivityTimeline';
import { ArchiveDoneDialog } from '../components/ArchiveDoneDialog';
import { MessagesPanel } from '../components/MessagesPanel';
import { ProjectNotesPanel } from '../components/ProjectNotesPanel';
import { EmptyState, Loading } from '../components/EmptyState';
import { ExportModal } from '../components/ExportModal';
import { GithubImportModal } from '../components/GithubImportModal';
import { MilestonesModal } from '../components/MilestonesModal';
import { QuestionPrompt } from '../components/QuestionPrompt';
import { useProjectLayout } from '../components/shell/ProjectLayout';
import { SortableList } from '../components/SortableList';
import { MilestoneNamesContext, TaskCard } from '../components/TaskCard';
import { TaskFilterBar } from '../components/TaskFilterBar';
import { TemplatesModal } from '../components/TemplatesModal';
import { TrashList } from '../components/TrashList';
import { useProjectTasks } from '../hooks/useProjectTasks';
import { btn, card, mutedText } from '../lib/ui';

type AsideTab = 'activity' | 'messages';

/**
 * The List tab (`/projects/:id/list`) on the shared `useProjectTasks` hook; the Board is `pages/project/BoardPage`.
 * UI-A T7 replaces this with `pages/project/ListPage.tsx` (rows, activity aside per spec 3.10).
 */
export function ProjectPage({ view: _view }: { view: 'list' }) {
  const { project, agents: agentList, openNewTask } = useProjectLayout();
  const projectId = project.id;
  const pt = useProjectTasks({ projectId, view: 'list', openNewTask });
  const { filtered, visible, counts, filtersActive, reorderable, trash } = pt;
  const moveTask = useMoveTask(projectId);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const activity = useProjectActivity(projectId);
  const questions = useProjectQuestions(projectId, 'open');
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [milestonesOpen, setMilestonesOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const githubStatus = useGithubStatus();
  const [asideTab, setAsideTab] = useState<AsideTab>('activity');
  const milestoneCount = pt.milestones.data?.length ?? 0;

  return (
    <MilestoneNamesContext.Provider value={pt.milestoneNames}>
    <div>
      {/* Project tools (Export / Templates / Milestones / GitHub import) move to the Settings tab in UI-A T11. */}
      <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
        {pt.archivableCount > 0 && (
          <button
            type="button"
            className={btn}
            onClick={() => setConfirmArchive(true)}
            title="Hide every done task from the list and from agents (reversible)"
          >
            Archive done ({pt.archivableCount})
          </button>
        )}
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
      </div>

      {questions.data && questions.data.length > 0 && (
        <section
          aria-labelledby="questions-heading"
          className="mb-4 rounded-board border border-purple-border bg-purple-panel p-3"
        >
          <h2 id="questions-heading" className="mb-2 text-sm font-semibold text-purple-text">
            {questions.data.length} question{questions.data.length === 1 ? '' : 's'} waiting for you
          </h2>
          <div className="space-y-2">
            {questions.data.map((q) => (
              <QuestionPrompt
                key={q.id}
                question={q}
                task={{ id: q.taskId, title: pt.taskIndex.get(q.taskId)?.title ?? `#${q.taskId}` }}
              />
            ))}
          </div>
        </section>
      )}

      <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_20rem]">
        <section className="min-w-0">
          <TaskFilterBar
            filters={pt.filters}
            counts={counts}
            agents={agentList}
            milestones={pt.milestones.data ?? []}
            onChange={pt.changeFilters}
            trash={{ count: trash.count, open: trash.open, onToggle: trash.toggle }}
          />

          {trash.open ? (
            <>
              {trash.query.isPending && <Loading />}
              {trash.query.error && <EmptyState title="Could not load the trash" description={trash.query.error.message} />}
              {trash.query.data && <TrashList projectId={projectId} trash={trash.query.data} />}
            </>
          ) : (
            <>
              {filtered.isPending && <Loading />}
              {filtered.error && <EmptyState title="Could not load tasks" description={filtered.error.message} />}
              {filtered.data && filtersActive && (
                <p className={`mb-2 text-xs ${mutedText}`} aria-live="polite">
                  {visible.length} of {counts.all} task{counts.all === 1 ? '' : 's'}
                </p>
              )}
              {filtered.data && visible.length === 0 && (
                filtersActive ? (
                  <EmptyState title="No tasks match these filters">
                    <button type="button" className={btn} onClick={pt.clearFilters}>
                      Clear filters
                    </button>
                  </EmptyState>
                ) : (
                  <EmptyState title="No tasks yet" description="Create a task, or let an agent add some." />
                )
              )}
              {!reorderable && visible.length > 1 && (
                <p className={`mb-2 text-xs ${mutedText}`}>
                  Clear the filters{pt.filters.archived ? ' and hide archived tasks' : ''} to reorder tasks.
                </p>
              )}
              {moveTask.error && (
                <p className="mb-2 text-sm text-red-text">Could not reorder: {moveTask.error.message}</p>
              )}
              <SortableList
                items={visible}
                label="Task"
                disabled={!reorderable}
                className={`space-y-2 ${filtered.isPlaceholderData ? 'opacity-60' : ''}`}
                onMove={(id, beforeId) => moveTask.mutate({ id, beforeId })}
              >
                {(t) => <TaskCard task={t} taskIndex={pt.taskIndex} selected={t.id === pt.selection.selectedId} />}
              </SortableList>
            </>
          )}
        </section>

        <aside>
          <ProjectNotesPanel projectId={projectId} />
          <div className="mt-4">
            <div className="mb-3 flex gap-1" role="tablist" aria-label="Project feed">
              {(['activity', 'messages'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  id={`aside-tab-${t}`}
                  aria-selected={asideTab === t}
                  aria-controls="aside-panel"
                  onClick={() => setAsideTab(t)}
                  className={`rounded-md px-2.5 py-1 text-sm font-semibold ${asideTab === t ? 'bg-primary-btn text-primary-btn-fg' : 'text-muted hover:bg-surface-muted'}`}
                >
                  {t === 'activity' ? 'Activity' : 'Messages'}
                </button>
              ))}
            </div>
            <div id="aside-panel" role="tabpanel" aria-labelledby={`aside-tab-${asideTab}`} className={`${card} p-3`}>
              {asideTab === 'activity' ? (
                <>
                  {activity.isPending && <Loading />}
                  {activity.error && <p className="text-sm text-red-text">{activity.error.message}</p>}
                  {activity.data && <ActivityTimeline activity={activity.data} linkTasks />}
                </>
              ) : (
                <MessagesPanel projectId={projectId} agents={agentList} />
              )}
            </div>
          </div>
        </aside>
      </div>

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
      <ExportModal
        projectId={projectId}
        projectName={project.name}
        open={exportOpen}
        onClose={() => setExportOpen(false)}
      />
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

import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { TaskWithCounts } from '@awm/shared';
import { useMilestones, useTasks, useUpdateTask } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { StatusBadge } from '@/components/common/StatusBadge';
import { DependencyGraph } from '@/components/graph/DependencyGraph';
import { GraphToolbar } from '@/components/graph/GraphToolbar';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { Card } from '@/components/ui/Card';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { layoutGraph } from '@/lib/graphLayout';
import { taskHref } from '@/lib/hrefs';

const parseMilestone = (raw: string | null) => raw ?? '';
const parseDone = (raw: string | null): '' | '1' => (raw === '1' ? '1' : '');
const ref = (t: TaskWithCounts) => `'#${t.id} ${t.title}'`;

/**
 * `/projects/:id/graph` (tab after List): the `blockedBy` dependency graph of the project's live, non-archived tasks
 * (`GET /tasks?milestone=`), done ones hidden unless `?done=1`, tasks without any dependency listed below it. Dragging
 * an edge asks for confirmation, then saves the dependent's `blockedBy` (`PATCH /api/tasks/:id`; the server rejects
 * cycles with 409, shown in the dialog).
 */
export function GraphPage() {
  const { project } = useProjectLayout();
  const [milestone, setMilestone] = useSearchParamState('milestone', parseMilestone, { default: '' });
  const [done, setDone] = useSearchParamState('done', parseDone, { default: '' });
  const showDone = done === '1';
  const tasks = useTasks(project.id, milestone ? { milestone } : undefined);
  const milestones = useMilestones(project.id);
  const update = useUpdateTask();
  const [pending, setPending] = useState<{ from: TaskWithCounts; to: TaskWithCounts } | null>(null);

  const all = tasks.data;
  const layout = useMemo(() => layoutGraph(all ?? [], { showDone }), [all, showDone]);

  const askConnect = (from: string, to: string) => {
    const a = all?.find((t) => t.id === from);
    const b = all?.find((t) => t.id === to);
    if (a && b) setPending({ from: a, to: b });
  };
  const save = () => {
    if (!pending) return;
    const { from, to } = pending;
    update.mutate(
      { id: to.id, projectId: project.id, patch: { blockedBy: [...to.blockedBy, from.id] } },
      { onSuccess: () => setPending(null) },
    );
  };

  return (
    <div className="flex flex-col gap-[18px]">
      <GraphToolbar
        milestones={milestones.data ?? []}
        milestone={milestone}
        onMilestoneChange={setMilestone}
        showDone={showDone}
        onShowDoneChange={(on) => setDone(on ? '1' : '')}
        counts={{ tasks: layout.nodes.length + layout.unlinked.length, dependencies: layout.edges.length, unlinked: layout.unlinked.length }}
      />

      {tasks.isPending && <Loading />}
      {tasks.error && !all && <EmptyState title="Could not load the tasks" description={tasks.error.message} />}
      {all && layout.nodes.length === 0 && (
        <EmptyState title="No dependencies yet: add blockedBy on a task, or drag from one node to another" />
      )}
      {all && layout.nodes.length > 0 && (
        <Card className="p-3">
          <DependencyGraph layout={layout} tasks={all} onConnect={askConnect} />
        </Card>
      )}
      {layout.unlinked.length > 0 && (
        <Card as="section" aria-labelledby="graph-unlinked" className="flex flex-col">
          <h2 id="graph-unlinked" className="px-4 pt-3 pb-2 text-sm font-semibold">
            Unlinked tasks
          </h2>
          <ul className="divide-y divide-divider border-t border-divider">
            {layout.unlinked.map((t) => (
              <li key={t.id}>
                <Link to={taskHref(t)} className="flex items-center gap-3 px-4 py-2 text-sm hover:bg-bg">
                  <StatusBadge status={t.status} />
                  <span className="min-w-0 truncate">{t.title}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => !open && setPending(null)}
        title="Add dependency"
        confirmLabel="Add dependency"
        pendingLabel="Saving..."
        danger={false}
        mutation={update}
        onConfirm={save}
      >
        {pending && `Make ${ref(pending.to)} wait for ${ref(pending.from)}?`}
      </ConfirmDialog>
    </div>
  );
}

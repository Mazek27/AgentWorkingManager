import { type PointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMilestones, useTaskRelations, useTasks, useUpdateTask } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { DependencyGraph } from '@/components/graph/DependencyGraph';
import { DragLine } from '@/components/graph/DragLine';
import { GraphToolbar } from '@/components/graph/GraphToolbar';
import { UnlinkedTasks } from '@/components/graph/UnlinkedTasks';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { Card } from '@/components/ui/Card';
import { useEdgeDrag } from '@/hooks/useEdgeDrag';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { connectPatch, connectProblem, type KeyConnect, keyConnectStep, layoutGraph } from '@/lib/tasks/graphLayout';

const parseMilestone = (raw: string | null) => raw ?? '';
const parseDone = (raw: string | null): '' | '1' => (raw === '1' ? '1' : '');
const parseRel = (raw: string | null): '' | '0' => (raw === '0' ? '0' : '');

/**
 * Where focus goes once the dialog for a dependency on `id` closed: the task link of its graph node after a save
 * (`[data-graph]`, the `DependencyGraph` group), else of its node or unlinked row, whichever is drawn first.
 */
export function refocusSelector(id: string, saved: boolean): string {
  // A quoted attribute value only needs `"` and `\` escaped (task ids are nanoids anyway).
  const value = id.replace(/["\\]/g, '\\$&');
  return `${saved ? '[data-graph] ' : ''}[data-node-id="${value}"] a`;
}

/** A proposed edge: `to` waits for `from`; the titles as at the drop (the dialog shows the current ones). */
interface PendingEdge {
  from: string;
  to: string;
  titles: Record<string, string>;
}

/**
 * `/projects/:id/graph` (tab after List): the `blockedBy` dependency graph of the project's live, non-archived tasks
 * (`GET /tasks?milestone=`), done ones hidden unless `?done=1`, task relations drawn dashed / dotted unless `?rel=0` (done and rel are remembered in this browser, scope `graph`, a URL param wins; `milestone` is not), tasks without any dependency listed below it. A
 * dependency is dragged from a task's handle (graph node or unlinked row) onto another task, or picked with the
 * keyboard (Enter on the handle, then Enter on the dependent, see `keyConnectStep`); after the client checks
 * and a confirmation, the dependent's `blockedBy` is saved (`PATCH /api/tasks/:id`, built from the tasks as they are at
 * save time; the server rejects cycles with 409, shown in the dialog).
 */
export function GraphPage() {
  const { project } = useProjectLayout();
  const [milestone, setMilestone] = useSearchParamState('milestone', parseMilestone, { default: '' });
  const [done, setDone] = useSearchParamState('done', parseDone, { default: '', persist: 'graph' });
  const showDone = done === '1';
  const [rel, setRel] = useSearchParamState('rel', parseRel, { default: '', persist: 'graph' });
  const showRelations = rel !== '0';
  const tasks = useTasks(project.id, { view: 'graph' as const, ...(milestone ? { milestone } : {}) });
  const milestones = useMilestones(project.id);
  const relations = useTaskRelations(project.id);
  // A failed query (an older server answers 404) means no relation edges.
  const relationEdges = relations.isError ? undefined : relations.data;
  const hasRelations = (relationEdges?.length ?? 0) > 0;
  const update = useUpdateTask();
  const [pending, setPending] = useState<PendingEdge | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saveProblem, setSaveProblem] = useState<string | null>(null);
  // The dependent of the closed dialog: focus moves to its task link once it is drawn (after a save its graph node,
  // which may appear only with the refetched list; after a cancel its node or unlinked row). Radix cannot restore it:
  // the unlinked row that opened the dialog is gone after a save, so focus would drop to <body>.
  const [refocus, setRefocus] = useState<{ id: string; saved: boolean } | null>(null);

  // `useTasks` keeps the previous milestone's rows while the new filter loads: they are stale, not to be dragged on.
  const stale = tasks.isPlaceholderData;
  const all = tasks.data;
  const layout = useMemo(
    () => layoutGraph(all ?? [], { showDone, relations: showRelations ? relationEdges : undefined }),
    [all, showDone, showRelations, relationEdges],
  );
  const shownCount = layout.nodes.length + layout.unlinked.length;

  const propose = (from: string, to: string) => {
    if (stale) return;
    const why = connectProblem(from, to, all ?? []);
    setProblem(why);
    if (why) return;
    const titles = Object.fromEntries(
      (all ?? []).filter((t) => t.id === from || t.id === to).map((t) => [t.id, t.title]),
    );
    setSaveProblem(null);
    setPending({ from, to, titles });
  };
  const { drag, start, cancel } = useEdgeDrag(propose);
  const [picking, setPicking] = useState<KeyConnect>(null);
  // Stable handlers (the latest closure through a ref): a pointermove re-renders this page, but the memoised graph
  // nodes and unlinked rows only re-render when their own props change.
  const pickImpl = (id: string) => {
    if (stale) return;
    const step = keyConnectStep(picking, id);
    setPicking(step.next);
    if (step.next) setProblem(null);
    if (step.edge) propose(step.edge.from, step.edge.to);
  };
  const pickRef = useRef(pickImpl);
  pickRef.current = pickImpl;
  const pick = useCallback((id: string) => pickRef.current(id), []);
  const startDrag = useCallback(
    (id: string, e: PointerEvent<Element>) => {
      if (!stale) start(id, e);
    },
    [stale, start],
  );
  useEscapeKey(() => {
    if (drag) cancel();
    else if (picking) setPicking(null);
    else if (problem) setProblem(null);
    else return false;
  });

  const title = (id: string) => all?.find((t) => t.id === id)?.title ?? pending?.titles[id] ?? '';
  const keyOf = (id: string) => all?.find((t) => t.id === id)?.key ?? null;
  const ref = (id: string) => `'${keyOf(id) ?? `#${id}`} ${title(id)}'`;
  const save = () => {
    if (!pending) return;
    // From the current list, not the drop-time snapshot: a live-update refresh may have changed the dependent's blockedBy.
    const patch = connectPatch(pending.from, pending.to, all ?? []);
    if (!patch.ok) {
      setSaveProblem(patch.problem);
      return;
    }
    setSaveProblem(null);
    update.mutate(
      { id: patch.id, projectId: project.id, patch: { blockedBy: patch.blockedBy } },
      {
        onSuccess: () => {
          setPending(null);
          setRefocus({ id: patch.id, saved: true });
        },
      },
    );
  };
  useEffect(() => {
    if (!refocus || pending) return;
    const link = document.querySelector<HTMLElement>(refocusSelector(refocus.id, refocus.saved));
    if (!link) return; // not drawn yet: the refetched task list re-runs this effect
    // After the dialog's own focus restore (Radix moves focus back, or to <body>, in a timeout when it unmounts).
    const timer = setTimeout(() => {
      link.focus();
      setRefocus(null);
    }, 0);
    return () => clearTimeout(timer);
  }, [refocus, pending, layout]);

  // One live region that stays mounted (a region inserted together with its text is not reliably announced); the
  // visible lines below carry no role, so nothing is read twice.
  const announcement = picking
    ? `${ref(picking.from)} is the prerequisite: press Enter on the task that should wait for it (Esc cancels).`
    : (problem ?? (stale ? 'Loading tasks...' : ''));

  return (
    <div className="flex flex-col gap-[18px]">
      <GraphToolbar
        milestones={milestones.data ?? []}
        milestone={milestone}
        onMilestoneChange={setMilestone}
        showDone={showDone}
        onShowDoneChange={(on) => setDone(on ? '1' : '')}
        showRelations={showRelations}
        onShowRelationsChange={(on) => setRel(on ? '' : '0')}
        hasRelations={hasRelations}
        counts={{ tasks: shownCount, dependencies: layout.edges.length, unlinked: layout.unlinked.length }}
      />

      <p role="status" className="sr-only">
        {announcement}
      </p>
      {picking && (
        <p aria-hidden="true" className="rounded-ctl border border-accent bg-accent-row px-3 py-2 text-sm">
          {announcement}
        </p>
      )}
      {problem && (
        <p
          aria-hidden="true"
          className="rounded-ctl border border-amber-chip bg-amber-chip px-3 py-2 text-sm text-amber-text"
        >
          {problem}
        </p>
      )}
      {tasks.isPending && <Loading />}
      {stale && (
        <p aria-hidden="true" className="text-sm text-muted">
          Loading tasks...
        </p>
      )}
      {tasks.error && !all && <EmptyState title="Could not load the tasks" description={tasks.error.message} />}
      {all && shownCount === 0 && (
        <EmptyState title="No tasks in this view" description="Pick another milestone or turn on Show done." />
      )}
      {all && shownCount > 0 && layout.nodes.length === 0 && (
        <EmptyState
          title="No dependencies yet"
          description="Drag the handle of a task below onto another task (or press Enter on the handle, then on the other task) to make that task wait for it, or add blockedBy on a task page."
        />
      )}
      {all && layout.nodes.length > 0 && (
        <Card className="p-0">
          <div aria-busy={stale} className={stale ? 'opacity-50' : undefined}>
            <DependencyGraph
              layout={layout}
              dropTarget={drag?.over}
              onHandlePointerDown={startDrag}
              pickFrom={picking?.from}
              pickFromKey={picking ? keyOf(picking.from) : null}
              onPick={pick}
            />
          </div>
        </Card>
      )}
      {layout.unlinked.length > 0 && (
        <UnlinkedTasks
          tasks={layout.unlinked}
          dropTarget={drag?.over}
          onHandlePointerDown={startDrag}
          pickFrom={picking?.from}
          pickFromKey={picking ? keyOf(picking.from) : null}
          onPick={pick}
        />
      )}
      <DragLine drag={drag} />

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (open || !pending) return;
          setRefocus({ id: pending.to, saved: false });
          setPending(null);
        }}
        title="Add dependency"
        confirmLabel="Add dependency"
        pendingLabel="Saving..."
        danger={false}
        mutation={update}
        error={saveProblem ? new Error(saveProblem) : update.error}
        onConfirm={save}
      >
        {pending && `Make ${ref(pending.to)} wait for ${ref(pending.from)}?`}
      </ConfirmDialog>
    </div>
  );
}

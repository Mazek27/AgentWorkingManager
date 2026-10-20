import type { TimeTravelBoard } from '@awm/shared';
import { countLabel } from '@/lib/format';
import { fieldsText, restoreScope } from '@/lib/tasks/timeTravel';

/** What a restore writes and what it leaves (the body of RestoreBoardDialog). */
export function RestorePlanSummary({ plan }: { plan: TimeTravelBoard['restore'] }) {
  const more = plan.unrecoverableTotal - plan.unrecoverable.length;
  return (
    <div className="space-y-2">
      <p>
        This writes back <strong>{restoreScope(plan)}</strong> ({countLabel(plan.changes, 'change')}) as they were at
        that moment. Tasks and subtasks created since go to the trash. Milestones, note entries, documents and questions
        are not touched.
      </p>
      {plan.liveAgentTasks.length > 0 && (
        <div role="alert" className="rounded-board border border-amber-bar/60 bg-amber-chip px-3 py-2 text-amber-text">
          <p className="font-medium">
            {plan.liveAgentTasks.length === 1 ? 'An agent is' : 'Agents are'} working on{' '}
            {countLabel(plan.liveAgentTasks.length, 'task')} this changes. Each agent gets a direct message after the
            restore:
          </p>
          <ul className="mt-1 list-disc pl-5 text-xs" aria-label="Tasks held by live agents">
            {plan.liveAgentTasks.map((t) => (
              <li key={t.taskId}>
                "{t.title}": {t.agentName}
              </li>
            ))}
          </ul>
        </div>
      )}
      <p>
        The server saves a copy of the database first; the activity log records the restore, so it can be undone the
        same way.
      </p>
      {plan.unrecoverableTotal > 0 && (
        <div>
          <p className="font-medium">
            Not restored as they were (the log cannot tell their earlier value, or it names something deleted since; a
            label set gets its surviving labels back):
          </p>
          <ul className="mt-1 list-disc pl-5 text-xs" aria-label="Unrecoverable fields">
            {plan.unrecoverable.map((u) => (
              <li key={`${u.taskId}:${u.subtaskId ?? ''}`}>
                {u.subtaskId ? 'subtask ' : ''}"{u.title}": {fieldsText(u.fields)}
              </li>
            ))}
            {more > 0 && <li>and {countLabel(more, 'more item')}</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

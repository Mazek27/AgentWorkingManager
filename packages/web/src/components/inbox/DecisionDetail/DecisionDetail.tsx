import { type Decision, decisionLabel } from '@awm/shared';
import { Link } from 'react-router';
import { MarkdownText } from '@/components/common/MarkdownText';
import { taskPath } from '@/lib/nav/hrefs';

const SECTIONS = [
  ['context', 'Context'],
  ['decision', 'Decision'],
  ['consequences', 'Consequences'],
] as const;

/** Right pane of the Inbox "Decisions" tab: the selected proposal's context, decision and consequences. */
export function DecisionDetail({ decision: d, projectName }: { decision: Decision; projectName: string }) {
  return (
    <section
      aria-label="Selected decision"
      className="flex min-w-0 flex-[2_1_520px] flex-col gap-4 px-5 py-6 md:px-8 md:py-7"
    >
      <div className="w-full max-w-[640px]">
        <p className="text-xs text-muted">
          {decisionLabel(d.number)} · {projectName}
          {d.taskId && (
            <>
              {' · from '}
              <Link to={taskPath(d.projectId, d.taskId)} className="text-accent-text hover:underline">
                {d.taskTitle ?? 'a task'}
              </Link>
            </>
          )}
        </p>
        <h2 className="mt-1 text-xl font-bold">{d.title}</h2>
        {SECTIONS.map(([key, label]) => {
          const text = d[key];
          if (!text) return null;
          return (
            <div key={key} className="mt-4">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">{label}</h3>
              <MarkdownText source={text} className="text-[14px] leading-[1.55] text-prose" />
            </div>
          );
        })}
      </div>
    </section>
  );
}

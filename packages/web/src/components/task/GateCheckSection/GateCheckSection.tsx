import { staleCommandGates, type GateCheck, type GateCheckStep, type GateResult, type Project } from '@awm/shared';
import { RelativeTime } from '@/components/common/RelativeTime';
import { LinkAnchor } from '@/components/task/LinkAnchor';
import { TaskSection } from '@/components/task/TaskSection';
import { GateChip, staleCommandsText } from '@/components/tasks/GateChip';
import { Icon } from '@/components/ui/Icon';
import { useTick } from '@/hooks/useTick';
import { commitHref, type LinkProject } from '@/lib/links/repo';
import { cn } from '@/lib/utils';

/** Labels of the known gates (`GATE_NAMES`); a newer gate name (e.g. `review`) is shown as it is. */
const GATE_LABELS: Record<string, string> = {
  size: 'Size',
  protectedPaths: 'Protected paths',
  testChange: 'Test change',
  build: 'Build',
  test: 'Tests',
};

export const gateLabel = (gate: string) => GATE_LABELS[gate] ?? gate;

const STEP_LABELS: Record<GateCheckStep, string> = {
  push: 'git push',
  'pr-create': 'gh pr create',
  'pr-merge': 'gh pr merge',
  manual: 'awm-gate',
};

function ResultIcon({ status }: { status: GateResult['status'] }) {
  const label = status === 'pass' ? 'passed' : status === 'fail' ? 'failed' : 'skipped';
  return (
    <span role="img" aria-label={label} className="inline-flex w-3.5 justify-center">
      {status === 'pass' && <Icon name="check" className="size-3.5 text-green-text" />}
      {status === 'fail' && <Icon name="close" className="size-3.5 text-red-text" />}
      {status === 'skip' && <span className="text-muted">–</span>}
    </span>
  );
}

function ResultRow({ result }: { result: GateResult }) {
  return (
    <li className="flex items-start gap-2 text-sm">
      <span className="mt-0.5 shrink-0">
        <ResultIcon status={result.status} />
      </span>
      <span className="shrink-0 font-medium">{gateLabel(result.gate)}</span>
      <span className={cn('min-w-0 break-words', result.status === 'fail' ? 'text-red-text' : 'text-muted')}>{result.detail}</span>
    </li>
  );
}

/**
 * The task's latest gate check (CONTRACT "Gates"): one row per gate result and a footer with HEAD (a commit link when
 * the project has a repo URL), the base, the step, when it ran, "uncommitted changes" when it ran on a dirty tree and
 * "<gate> command changed" when the project's build / test command differs from the one the check ran with
 * (`project.gates`). `compact` (ReviewPanel) shows the chip and the failed gates only. Renders nothing without a check.
 */
export function GateCheckSection({
  check,
  project,
  compact = false,
}: {
  check: GateCheck | null | undefined;
  project?: LinkProject & Partial<Pick<Project, 'gates'>>;
  compact?: boolean;
}) {
  const now = useTick();
  if (!check) return null;
  const sha7 = check.sha.slice(0, 7);
  const gates = project?.gates;
  const stale = staleCommandGates(check, gates);
  const staleNote = stale.length > 0 && <span className="text-amber-text">{staleCommandsText(stale)} changed since this check</span>;
  if (compact) {
    const failed = check.results.filter((r) => r.status === 'fail');
    return (
      <div className="flex flex-col gap-1.5" aria-label="Gates">
        <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-muted">
          Gates at {sha7}
          <GateChip check={check} gates={gates} />
          {check.dirty && <span className="text-amber-text">uncommitted changes</span>}
          {staleNote}
        </div>
        {failed.length > 0 && (
          <ul className="flex flex-col gap-1">
            {failed.map((r, i) => (
              <ResultRow key={`${r.gate}-${i}`} result={r} />
            ))}
          </ul>
        )}
      </div>
    );
  }
  const href = commitHref(check.sha, project);
  return (
    <TaskSection headingId="gates-heading" title="Gates" actions={<GateChip check={check} gates={gates} />}>
      <ul className="flex flex-col gap-1.5">
        {check.results.map((r, i) => (
          <ResultRow key={`${r.gate}-${i}`} result={r} />
        ))}
      </ul>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <span>
          HEAD{' '}
          <LinkAnchor href={href} tip={check.sha} className="font-mono" linkClassName="text-accent-text hover:underline">
            {sha7}
          </LinkAnchor>
        </span>
        <span>vs {check.base}</span>
        <span>{STEP_LABELS[check.step] ?? check.step}</span>
        <RelativeTime iso={check.checkedAt} now={now} />
        {check.dirty && <span className="text-amber-text">uncommitted changes</span>}
        {staleNote}
      </p>
    </TaskSection>
  );
}

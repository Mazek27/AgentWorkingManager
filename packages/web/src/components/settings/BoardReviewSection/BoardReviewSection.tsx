import type { Project, ReviewSettings } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { useResetReviewSettings, useReviewSettings, useRunReview, useSetReviewSettings } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { FormField } from '@/components/common/FormField';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { SectionCard } from '@/components/common/SectionCard';
import { ReviewFindingList } from '@/components/review/ReviewFindingList';
import { NextRunsPreview } from '@/components/settings/ScheduleForm/NextRunsPreview';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useTick } from '@/hooks/useTick';
import {
  canSubmitReview,
  defaultReviewForm,
  isReviewAutoDisabled,
  isReviewFormDirty,
  type ReviewFormState,
  reviewFormErrors,
  reviewFormFrom,
  reviewFormKey,
  toSetReviewInput,
} from '@/lib/projects/review';
import { browserTimeZone, formatRunTime, previewRuns } from '@/lib/projects/schedules';

const CRON_HINT =
  'minute hour day-of-month month day-of-week, e.g. 0 8 * * 1-5 = weekdays 08:00; also @daily, @weekly, @monthly.';

/**
 * "Board review" section of the Settings tab (CONTRACT "Board review"): schedule (cron + zone), thresholds of the
 * heuristics, advisory flags for the `awm:board-review` plugin agent, "Run now" and the last result. The server
 * only refreshes the result and posts a message; the agent that comments on the findings is started from Claude Code.
 */
export function BoardReviewSection({ project }: { project: Project }) {
  const settings = useReviewSettings(project.id);
  return (
    <SectionCard
      id="board-review"
      title="Board review"
      intro="Finds stale in-progress tasks, thin to-dos, duplicate titles, orphaned tasks, tasks in progress without an assignee, old questions and overdue milestones. The result refreshes on a schedule and posts a project message when it has findings."
    >
      <p className="text-xs text-muted">
        The <span className="font-mono">awm:board-review</span> agent comments on these findings: start it from Claude
        Code. The server only refreshes the result and posts a message.
      </p>
      {settings.data && isReviewAutoDisabled(settings.data) && (
        <p role="status" className="rounded-ctl bg-amber-chip px-3 py-2 text-[13px] text-amber-text">
          The review was turned off after {settings.data.consecutiveFailures} failed runs in a row
          {settings.data.lastError ? `: ${settings.data.lastError}` : ''}. Save the schedule again to turn it back on.
        </p>
      )}
      {settings.isPending ? (
        <Loading />
      ) : settings.data ? (
        // Remounted when the saved configuration changes (also from another tab), not on run bookkeeping.
        <ReviewForm key={reviewFormKey(settings.data)} project={project} settings={settings.data} />
      ) : null}
      <MutationError error={settings.error} />
    </SectionCard>
  );
}

function ReviewForm({ project, settings }: { project: Project; settings: ReviewSettings }) {
  const save = useSetReviewSettings(project.id);
  const reset = useResetReviewSettings(project.id);
  const run = useRunReview(project.id);
  const confirm = useDisclosure();
  const now = useTick(30_000);
  // No stored row (createdAt null) = the defaults in the browser's zone; the fields still show what is effective.
  const [f, setState] = useState<ReviewFormState>(() =>
    settings.createdAt === null
      ? { ...defaultReviewForm(browserTimeZone()), ...pickDefaults(settings) }
      : reviewFormFrom(settings),
  );
  const set = (patch: Partial<ReviewFormState>) => {
    run.reset();
    setState((prev) => ({ ...prev, ...patch }));
  };
  const preview = previewRuns(f.cron, f.timezone, new Date());
  const errors = reviewFormErrors(f);
  const stored = settings.createdAt !== null;
  const dirty = !stored || isReviewFormDirty(f, settings);
  const pending = save.isPending || reset.isPending;
  const canSubmit = canSubmitReview(f, preview);
  const last = settings.lastResult;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (canSubmit && dirty) save.mutate(toSetReviewInput(f));
  };

  const num = (
    id: string,
    label: string,
    hint: string,
    key: 'staleDays' | 'questionDays' | 'minSteps' | 'duplicateThreshold' | 'unassignDays',
    props: { min: number; max: number; step?: number },
  ) => (
    <FormField id={id} label={label} hint={hint} error={errors[key]}>
      <Input
        id={id}
        type="number"
        inputMode={key === 'duplicateThreshold' ? 'decimal' : 'numeric'}
        value={f[key]}
        onChange={(e) => set({ [key]: e.target.value })}
        aria-invalid={errors[key] ? true : undefined}
        {...props}
      />
    </FormField>
  );

  return (
    <>
      <form onSubmit={submit} className="flex flex-col gap-3" aria-label="Board review settings">
        <label className="flex cursor-pointer items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-accent"
            checked={f.enabled}
            onChange={(e) => set({ enabled: e.target.checked })}
          />
          <span className="flex flex-col gap-0.5">
            <span className="font-semibold">Run on a schedule</span>
            <span className="text-muted">Off: the report is only refreshed by Run now.</span>
          </span>
        </label>
        <div className="grid gap-3 sm:grid-cols-[1fr_1fr]">
          <FormField id="br-cron" label="Cron" hint={CRON_HINT} error={preview.error ?? undefined}>
            <Input
              id="br-cron"
              className="font-mono"
              value={f.cron}
              onChange={(e) => set({ cron: e.target.value })}
              maxLength={200}
              required
              aria-invalid={preview.error ? true : undefined}
            />
          </FormField>
          <FormField id="br-tz" label="Time zone" hint="IANA name, e.g. UTC or Europe/Warsaw.">
            <Input
              id="br-tz"
              value={f.timezone}
              onChange={(e) => set({ timezone: e.target.value })}
              maxLength={64}
              required
            />
          </FormField>
        </div>
        <NextRunsPreview runs={preview.runs} timeZone={f.timezone} enabled={f.enabled} />
        <div className="grid gap-3 sm:grid-cols-2">
          {num('br-stale', 'Stale after (days)', 'In progress without activity.', 'staleDays', { min: 1, max: 90 })}
          {num('br-question', 'Question open (days)', 'An unanswered question counts as old.', 'questionDays', {
            min: 1,
            max: 90,
          })}
          {num('br-steps', 'Minimum steps', 'A to-do with fewer subtasks (or no description) is thin.', 'minSteps', {
            min: 0,
            max: 10,
          })}
          {num('br-dup', 'Duplicate threshold', 'Title similarity, 0.5 to 1.', 'duplicateThreshold', {
            min: 0.5,
            max: 1,
            step: 0.05,
          })}
          {num(
            'br-unassign',
            'Unassign after (days)',
            'A to-do held by a stale or removed agent is unassigned, also with the schedule off.',
            'unassignDays',
            { min: 1, max: 90 },
          )}
        </div>
        <label className="flex cursor-pointer items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-accent"
            checked={f.allowProposals}
            onChange={(e) => set({ allowProposals: e.target.checked })}
          />
          <span className="flex flex-col gap-0.5">
            <span className="font-semibold">Allow proposals</span>
            <span className="text-muted">The board-review agent may file proposal tasks for its findings.</span>
          </span>
        </label>
        <label className="flex cursor-pointer items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-accent"
            checked={f.postMessage}
            onChange={(e) => set({ postMessage: e.target.checked })}
          />
          <span className="flex flex-col gap-0.5">
            <span className="font-semibold">Post a project message</span>
            <span className="text-muted">A run with findings posts a message pointing here.</span>
          </span>
        </label>
        <p className="text-xs text-muted">
          {settings.lastRunAt ? (
            <>
              Last run <RelativeTime iso={settings.lastRunAt} now={now} />
            </>
          ) : (
            'Never ran'
          )}
          {settings.nextRunAt && (
            <>
              {' · next run '}
              <time dateTime={settings.nextRunAt} className="font-mono">
                {formatRunTime(settings.nextRunAt, settings.timezone)}
              </time>
            </>
          )}
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {run.isSuccess && (
            <span className="mr-auto text-xs text-muted">
              {run.data.report.total} finding{run.data.report.total === 1 ? '' : 's'}
              {run.data.messageId ? '; message posted.' : '.'}
            </span>
          )}
          {stored && (
            <Button type="button" disabled={pending} onClick={confirm.onOpen}>
              Reset to defaults
            </Button>
          )}
          <Button type="button" disabled={run.isPending} onClick={() => run.mutate()}>
            {run.isPending ? 'Running...' : 'Run now'}
          </Button>
          <Button type="submit" variant="primary" disabled={!canSubmit || !dirty || pending}>
            Save
          </Button>
        </div>
        <MutationError error={save.error ?? run.error} />
      </form>
      {last && (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">
            Last result · {last.total} finding{last.total === 1 ? '' : 's'}
            {settings.lastRunAt && (
              <span className="font-normal text-muted">
                {' · '}
                <RelativeTime iso={settings.lastRunAt} now={now} />
              </span>
            )}
          </h3>
          <ReviewFindingList projectId={project.id} report={last} />
        </div>
      )}
      <ConfirmDialog
        {...confirm.dialogProps}
        title="Reset board review"
        confirmLabel="Reset"
        mutation={reset}
        onConfirm={() => reset.mutate(undefined, { onSuccess: confirm.onClose })}
      >
        Removes the schedule and the thresholds of this project; the review goes back to the defaults and stays off.
      </ConfirmDialog>
    </>
  );
}

/** Thresholds of the defaults object the server returns for a project without a stored row. */
function pickDefaults(s: ReviewSettings): Partial<ReviewFormState> {
  const f = reviewFormFrom(s);
  return {
    cron: f.cron,
    staleDays: f.staleDays,
    questionDays: f.questionDays,
    minSteps: f.minSteps,
    duplicateThreshold: f.duplicateThreshold,
    unassignDays: f.unassignDays,
    allowProposals: f.allowProposals,
    postMessage: f.postMessage,
  };
}

import type { PrMergeAction, Project } from '@awm/shared';
import { useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { useFreshGithubStatus } from '@/components/github/useFreshGithubStatus';
import { Select, type SelectOption } from '@/components/ui/Select';
import { githubUnavailableReason } from '@/lib/links/github';

/** The select's options; `in_review` only exists with the review gate (the server answers 409 otherwise). */
export function mergeActionOptions(reviewRequired: boolean): SelectOption<PrMergeAction>[] {
  return [
    { value: 'none', label: 'Do nothing' },
    { value: 'in_review', label: 'Move the task to In review', disabled: !reviewRequired },
    { value: 'done', label: 'Move the task to Done' },
  ];
}

/** The hint under the select for the current value. */
export function mergeActionHint(action: PrMergeAction, reviewRequired: boolean): string {
  if (action === 'none') return 'A merge is only recorded in the task activity.';
  if (action === 'done' && reviewRequired)
    return 'This project requires review, so a merge moves the task to In review instead.';
  if (action === 'in_review' && !reviewRequired)
    return 'The review gate is off, so a merge does nothing; turn the gate on or pick Done.';
  return `When the last open pull request of a task merges, the task moves to ${action === 'done' ? 'Done' : 'In review'}.`;
}

/**
 * "Pull requests" section of the Settings tab (CONTRACT "PR status"): what a merge of a linked PR does to the task
 * (`Project.prMergeAction`), saved on change with `PATCH /api/projects/:id`. Disabled with the reason while the server
 * has no usable GitHub token (no status is polled then).
 */
export function PrMergeSection({ project }: { project: Project }) {
  const update = useUpdateProject();
  const status = useFreshGithubStatus();
  const unavailable = status.error ? status.error.message : githubUnavailableReason(status.data);
  const action = project.prMergeAction ?? 'none';
  return (
    <SectionCard
      id="pull-requests"
      title="Pull requests"
      intro="AWM polls the state and CI checks of linked GitHub pull requests and shows them next to each PR link."
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <label htmlFor="pr-merge-action" className="font-semibold">
          When a linked PR merges
        </label>
        <Select
          id="pr-merge-action"
          value={action}
          options={mergeActionOptions(project.reviewRequired)}
          disabled={!!unavailable || update.isPending}
          onValueChange={(prMergeAction) => update.mutate({ id: project.id, patch: { prMergeAction } })}
        />
      </div>
      <p className="text-[13px] text-muted">{mergeActionHint(action, project.reviewRequired)}</p>
      {unavailable && (
        <p role="status" className="rounded-ctl bg-amber-chip px-3 py-2 text-[13px] text-amber-text">
          {unavailable}
        </p>
      )}
      <MutationError error={update.error} />
    </SectionCard>
  );
}

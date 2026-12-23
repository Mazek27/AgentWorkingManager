import { type Decision, GRANT_LIMITS_MAX, GRANT_TOPIC_MAX } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { useCreateGrant, useDecisions, useRevokeGrant } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { FormField } from '@/components/common/FormField';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { useConfirm } from '@/hooks/useConfirm';
import { useTick } from '@/hooks/useTick';
import { defaultGrantDate, grantState, grantValidUntil, localDate } from '@/lib/projects/grants';

/** Topic, optional limits and the last day of a new standing grant. */
export function GrantForm({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const create = useCreateGrant(projectId);
  const [topic, setTopic] = useState('');
  const [limits, setLimits] = useState('');
  const [until, setUntil] = useState(() => defaultGrantDate());
  const validUntil = grantValidUntil(until);
  const canSubmit = topic.trim() !== '' && validUntil !== null && !create.isPending;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit || !validUntil) return;
    create.mutate(
      { topic: topic.trim(), ...(limits.trim() ? { limits: limits.trim() } : {}), validUntil },
      { onSuccess: onDone },
    );
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <FormField
        id="grant-topic"
        label="Topic"
        hint="Agents asking with this topic get the consent. It replaces a live grant on the same topic."
      >
        <Input
          id="grant-topic"
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          maxLength={GRANT_TOPIC_MAX}
          required
          autoFocus
          placeholder="run-budget"
        />
      </FormField>
      <FormField id="grant-limits" label="Limits (optional)">
        <Textarea
          id="grant-limits"
          rows={3}
          value={limits}
          onChange={(e) => setLimits(e.target.value)}
          maxLength={GRANT_LIMITS_MAX}
        />
      </FormField>
      <FormField
        id="grant-until"
        label="Valid until (end of day)"
        error={validUntil ? undefined : 'Pick today or a later date.'}
      >
        <Input
          id="grant-until"
          type="date"
          inline
          min={localDate(Date.now())}
          value={until}
          onChange={(e) => setUntil(e.target.value)}
          aria-describedby={validUntil ? undefined : 'grant-until-error'}
          required
        />
      </FormField>
      <MutationError error={create.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onDone}>Back</Button>
        <Button type="submit" variant="primary" disabled={!canSubmit}>
          {create.isPending ? 'Saving...' : 'Create grant'}
        </Button>
      </div>
    </form>
  );
}

/** The standing grants of the Notes tab, newest first: state, create, revoke (CONTRACT "Standing grants"). */
export function GrantsPanel({ projectId, className }: { projectId: string; className?: string }) {
  const now = useTick(30_000);
  const decisions = useDecisions(projectId);
  const revoke = useRevokeGrant();
  const confirm = useConfirm<Decision>();
  const [creating, setCreating] = useState(false);
  const grants = (decisions.data ?? []).filter((d) => d.grant).sort((a, b) => b.number - a.number);

  return (
    <SectionCard id="grants" title="Standing grants" className={className}>
      {decisions.isPending && <Loading />}
      <MutationError error={decisions.error} />
      {decisions.data && grants.length === 0 && (
        <p className="text-sm text-muted">No standing grants. A grant answers the agents' questions on its topic.</p>
      )}
      {grants.length > 0 && (
        <ul aria-label="Standing grants" className="divide-y divide-divider">
          {grants.map((d) => {
            const grant = d.grant;
            if (!grant) return null;
            const state = grantState(grant, d.status, now);
            return (
              <li key={d.id} className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 py-2.5 text-[13px]">
                <div className="min-w-0 flex-1 basis-48">
                  <p className="break-words font-semibold text-fg">{grant.topic}</p>
                  {grant.limits && <p className="whitespace-pre-wrap break-words text-fg-body">{grant.limits}</p>}
                  <p className="mt-0.5 text-xs text-muted">valid until {localDate(Date.parse(grant.validUntil))}</p>
                </div>
                <Badge tone={state.tone} semantic dot={state.tone}>
                  {state.label}
                </Badge>
                {state.label === 'active' && (
                  <Button
                    size="xs"
                    variant="danger"
                    aria-label={`Revoke ${grant.topic}`}
                    onClick={() => confirm.ask(d)}
                  >
                    Revoke
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div>
        <Button size="sm" onClick={() => setCreating(true)}>
          New grant
        </Button>
      </div>
      <Dialog open={creating} onOpenChange={setCreating}>
        {creating && (
          <DialogContent title="New standing grant">
            <GrantForm projectId={projectId} onDone={() => setCreating(false)} />
          </DialogContent>
        )}
      </Dialog>
      <ConfirmDialog
        {...confirm.dialogProps}
        title="Revoke grant"
        confirmLabel="Revoke"
        pendingLabel="Revoking..."
        mutation={revoke}
        onConfirm={() => {
          if (confirm.target) revoke.mutate({ id: confirm.target.id, projectId }, { onSuccess: confirm.close });
        }}
      >
        {confirm.target?.grant &&
          `Revoke the grant for "${confirm.target.grant.topic}"? Agents are asked about it again. This is final.`}
      </ConfirmDialog>
    </SectionCard>
  );
}

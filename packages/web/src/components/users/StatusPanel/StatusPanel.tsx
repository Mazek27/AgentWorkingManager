import type { BackupStatus, HealthDetails, UnhandledError } from '@awm/shared';
import type { ReactNode } from 'react';
import { useHealthDetails } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { SectionCard } from '@/components/common/SectionCard';
import { Badge } from '@/components/ui/Badge';
import { absoluteTime, formatBytes, formatDuration } from '@/lib/format';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-3 text-sm">
      <dt className="w-28 shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 flex-1">{children}</dd>
    </div>
  );
}

function embeddingsText(e: HealthDetails['embeddings']): string {
  if (!e) return 'Not available';
  if (!e.enabled) return 'Off (AWM_EMBED=off or sqlite-vec not loaded): recall uses text search only';
  const counts = `${e.embedded} embedded, ${e.pending} pending`;
  return e.ready
    ? `Ready, model ${e.model}, ${counts}`
    : `Not ready, model ${e.model}, ${counts}: vector recall is not working yet`;
}

function BackupRows({ b, now }: { b: BackupStatus; now: number }) {
  const last = b.last;
  return (
    <>
      <Row label="Backups">
        {b.enabled ? (
          <>
            On, <span className="font-mono text-xs">{b.cron}</span> ({b.timeZone}), next{' '}
            {b.nextRunAt ? absoluteTime(b.nextRunAt) : 'unknown'}, keep {b.keep}, max age {b.maxAgeDays} days
          </>
        ) : (
          'Off: no scheduled backups'
        )}
      </Row>
      <Row label="Last backup">
        {last ? (
          <>
            <Badge tone={last.ok ? 'green' : 'red'} semantic>
              {last.ok ? 'ok' : 'failed'}
            </Badge>{' '}
            <RelativeTime iso={last.lastRunAt} now={now} />
            {last.file && `, ${last.file}`}
            {last.ok && `, ${formatBytes(last.bytes)}`}
            {last.stage && `, ${last.stage} stage`}
            {last.copy &&
              (last.copy.ok ? `, copied${last.copy.target ? ` to ${last.copy.target}` : ''}` : ', copy failed')}
            {last.error && <p className="break-words text-xs text-red-600">{last.error}</p>}
            {last.copy?.error && <p className="break-words text-xs text-red-600">Copy: {last.copy.error}</p>}
          </>
        ) : (
          'No run yet'
        )}
      </Row>
    </>
  );
}

function ErrorItem({ e, now }: { e: UnhandledError; now: number }) {
  return (
    <li className="flex flex-col gap-1 border-t border-line py-2 text-sm first:border-t-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Badge tone="red" semantic>
          {e.source}
        </Badge>
        <span className="text-xs text-muted">
          <RelativeTime iso={e.at} now={now} />
        </span>
        {e.method && e.path && (
          <span className="font-mono text-xs">
            {e.method} {e.path}
          </span>
        )}
        {e.requestId && <span className="font-mono text-xs text-muted">req {e.requestId}</span>}
      </div>
      <span className="break-words">
        {e.name}: {e.message}
      </span>
      {e.stack && (
        <details className="text-xs text-muted">
          <summary className="cursor-pointer">Stack</summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap font-mono">{e.stack}</pre>
        </details>
      )}
    </li>
  );
}

/** Admin-only server status: version, DB, outboxes, embeddings, email and the unhandled-error counter with the recent errors. */
export function StatusPanel({ now }: { now: number }) {
  const q = useHealthDetails();
  const h = q.data;
  return (
    <SectionCard title="Server status">
      <MutationError error={q.error} />
      {h && (
        <div className="flex flex-col gap-3">
          <dl aria-label="Server status" className="flex flex-col gap-1.5">
            <Row label="Server">
              v{h.serverVersion}, protocol {h.protocolVersion}, up {formatDuration(h.uptimeSec * 1000)},{' '}
              {h.leader ? 'leader' : 'follower'}
              {h.status === 'draining' && (
                <>
                  {' '}
                  <Badge tone="amber" semantic>
                    draining
                  </Badge>
                </>
              )}
            </Row>
            <Row label="Database">
              {formatBytes(h.db.sizeBytes)}, WAL {formatBytes(h.db.walBytes)}, {h.db.migrations.applied} migrations
              (latest {h.db.migrations.latest ?? 'unknown'})
              {h.db.migrations.unknown.length > 0 && (
                <p role="alert" className="text-xs text-red-600">
                  Unknown migrations (database is newer than this build): {h.db.migrations.unknown.join(', ')}
                </p>
              )}
            </Row>
            <Row label="Outbox">
              Mail {h.outbox.mail.pending} pending, {h.outbox.mail.failed} failed; webhooks {h.outbox.webhooks.pending}{' '}
              pending, {h.outbox.webhooks.failed} failed
            </Row>
            <Row label="Embeddings">{embeddingsText(h.embeddings)}</Row>
            <Row label="Email">{h.email.enabled ? 'On' : 'Off'}</Row>
            {h.backup && <BackupRows b={h.backup} now={now} />}
            <Row label="Errors">
              {h.errors.total} since start (http {h.errors.bySource.http}, unhandledRejection{' '}
              {h.errors.bySource.unhandledRejection}, uncaughtException {h.errors.bySource.uncaughtException})
            </Row>
          </dl>
          {h.errors.recent.length > 0 ? (
            <ul aria-label="Recent errors" className="flex flex-col">
              {h.errors.recent.map((e, i) => (
                <ErrorItem key={`${e.at}-${i}`} e={e} now={now} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">No unhandled errors since start.</p>
          )}
        </div>
      )}
    </SectionCard>
  );
}

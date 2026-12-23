import { useMutationState, useQueryClient } from '@tanstack/react-query';
import { GRANT_FROM_ANSWER_KEY, type GrantFromAnswer } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';

/** Grants that failed after their answer was sent; mounted once by the app shell, so they outlive the answer form. */
export function GrantFailures() {
  const qc = useQueryClient();
  const failed = useMutationState({
    filters: { mutationKey: GRANT_FROM_ANSWER_KEY, status: 'error' },
    select: (mutation) => mutation,
  });
  if (failed.length === 0) return null;
  return (
    <div className="fixed bottom-4 left-4 z-50 flex max-w-[min(26rem,calc(100vw-2rem))] flex-col gap-2">
      {failed.map((m) => (
        <Card key={m.mutationId} className="flex flex-col items-start gap-1 px-4 py-3">
          <MutationError
            error={m.state.error}
            prefix={`Answer sent, but the grant for "${(m.state.variables as GrantFromAnswer).topic}" was not created: `}
          />
          <Button variant="link" className="text-xs" onClick={() => qc.getMutationCache().remove(m)}>
            Dismiss
          </Button>
        </Card>
      ))}
    </div>
  );
}

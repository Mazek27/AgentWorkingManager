import type { ProjectNotes } from '@awm/shared';
import { editorName } from '@/lib/notes/notes';
import { WarningIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';

/**
 * Shown while editing the project notes after a 409: someone saved meanwhile. "Reload" drops the draft for
 * the saved text, "Overwrite" saves the draft over it.
 */
export function NotesConflictAlert({
  latest,
  pending,
  onLoadLatest,
  onOverwrite,
}: {
  latest: ProjectNotes | undefined;
  pending: boolean;
  onLoadLatest: () => void;
  onOverwrite: () => void;
}) {
  return (
    <div role="alert" className="rounded-ctl border border-amber-bar/50 bg-amber-chip p-2.5 text-xs text-amber-text">
      {latest && (
        <Badge tone="amber" semantic icon={<WarningIcon />} className="mb-1.5">
          conflict: v{latest.version} on the server
        </Badge>
      )}
      <p>
        Notes were changed by {latest ? editorName(latest) : 'someone'} meanwhile
        {latest ? ` (now v${latest.version})` : ''}.
      </p>
      <div className="mt-1.5 flex gap-2">
        <Button onClick={onLoadLatest}>Reload</Button>
        <Button disabled={pending} onClick={onOverwrite}>
          Overwrite
        </Button>
      </div>
    </div>
  );
}

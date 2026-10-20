import type { ProjectNotes } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { notesMeta } from '@/lib/notes/notes';

/** Version ring chip + "edited 2h ago by Karol" chip in the notes card header; nothing for never-written notes. */
export function NotesHeaderMeta({
  notes,
  now,
}: {
  notes: Pick<ProjectNotes, 'version' | 'updatedAt' | 'updatedByName'>;
  now?: number;
}) {
  const meta = notesMeta(notes, now);
  if (!meta) return null;
  return (
    <>
      <Badge tone="neutral" mono ring>
        {meta.version}
      </Badge>
      <Badge className="text-muted">{meta.edited}</Badge>
    </>
  );
}

import type { LabelColor } from '@awm/shared';
import { LABEL_COLOR_CLASSES } from '@/lib/tasks/labels';
import { cn } from '@/lib/utils';

/** Label palette minus `gray` (reads as empty) and `red` (reads as an error). */
const TILE_TONES: readonly LabelColor[] = [
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'teal',
  'cyan',
  'blue',
  'violet',
  'pink',
];

/** FNV-1a (32 bit) of the key, mod the tone count: the same key always gets the same tone. */
export function projectTileTone(key: string): LabelColor {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return TILE_TONES[h % TILE_TONES.length] as LabelColor;
}

const SIZE_CLASSES = { sm: 'size-5 text-[10px]', md: 'size-7 text-xs' } as const;

/**
 * Rounded monogram tile of a project: the first two characters of its key on a tone hashed from the key.
 * `empty` (no tasks) is neutral. Decorative (`aria-hidden`): the project name sits beside it.
 */
export function ProjectTile({
  projectKey,
  size = 'md',
  empty = false,
  className,
}: {
  projectKey: string;
  size?: 'sm' | 'md';
  empty?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center rounded-[5px] font-bold uppercase leading-none',
        SIZE_CLASSES[size],
        empty ? 'bg-chip text-muted' : LABEL_COLOR_CLASSES[projectTileTone(projectKey)].chip,
        className,
      )}
      aria-hidden="true"
    >
      {projectKey.slice(0, 2)}
    </span>
  );
}

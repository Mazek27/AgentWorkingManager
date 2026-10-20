import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { cn } from '@/lib/utils';

export type ProjectType = 'github' | 'git' | 'local';

type TypedProject = { githubRepo?: string | null; repoUrl?: string | null; rootPath?: string | null };

/** github: a `githubRepo` is set; git: only a `repoUrl`; local: neither. */
export function projectType(project: Pick<TypedProject, 'githubRepo' | 'repoUrl'>): ProjectType {
  if (project.githubRepo) return 'github';
  if (project.repoUrl) return 'git';
  return 'local';
}

const META: Record<ProjectType, { label: string; aria: string; icon: 'github' | 'git-branch' | 'folder' }> = {
  github: { label: 'github', aria: 'GitHub project', icon: 'github' },
  git: { label: 'git', aria: 'Git project', icon: 'git-branch' },
  local: { label: 'local', aria: 'Local project', icon: 'folder' },
};

function tipFor(type: ProjectType, project: TypedProject): string {
  if (type === 'github') return project.githubRepo as string;
  if (type === 'git') return project.repoUrl as string;
  return project.rootPath || 'Local project, no remote';
}

/**
 * Where a project lives. Default: a bare 12px glyph (GitHub mark in the accent tint, git branch or folder muted) with
 * the remote or local path as tooltip. `chip`: the Meta chip with the glyph and `github` / `git` / `local`.
 */
export function ProjectTypeBadge({
  project,
  chip = false,
  className,
}: {
  project: TypedProject;
  chip?: boolean;
  className?: string;
}) {
  const type = projectType(project);
  const { label, aria, icon } = META[type];
  const tip = tipFor(type, project);
  if (chip) {
    return (
      <Badge
        icon={<Icon name={icon} />}
        tone={type === 'github' ? 'accent' : 'neutral'}
        className={className}
        tip={tip}
      >
        {label}
      </Badge>
    );
  }
  return (
    <Tip content={tip}>
      <span
        role="img"
        aria-label={aria}
        className={cn('inline-flex shrink-0 items-center', type === 'github' ? 'text-accent' : 'text-muted', className)}
      >
        <Icon name={icon} className="size-3" />
      </span>
    </Tip>
  );
}

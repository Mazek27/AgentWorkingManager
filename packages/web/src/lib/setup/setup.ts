import type { MyNotificationSettings } from '@awm/shared';

/** One checklist step: `href` is the settings section (or page) where the step is done. */
export interface SetupStep {
  id: string;
  label: string;
  done: boolean;
  href: string;
}

/** The slice of the project (+ its counts) the checklist reads; `ProjectWithCounts` satisfies it. */
export interface SetupProject {
  id: string;
  repoUrl: string | null;
  githubRepo?: string | null;
  definitionOfDone: readonly unknown[];
  taskCounts?: { done: number } | undefined;
}

export interface ProjectSetupInput {
  project: SetupProject;
  /** Label / template counts; undefined while loading (the step then counts as not done). */
  labelCount?: number | undefined;
  templateCount?: number | undefined;
  /** `GET /api/github/status`: a token is configured. */
  githubConfigured?: boolean | undefined;
  /** The viewer's notification settings, as loaded. */
  notificationSettings?: Pick<MyNotificationSettings, 'global'> | undefined;
  /** Agents registered in the project (removed ones included: the step is "ever registered"). */
  agentCount?: number | undefined;
}

const enc = encodeURIComponent;
const settingsHref = (projectId: string, section: string) => `/projects/${enc(projectId)}/settings#${section}`;

/** True when the global notification settings enable at least one channel for some kind. */
export function notificationsConfigured(settings: Pick<MyNotificationSettings, 'global'> | undefined): boolean {
  if (!settings) return false;
  return Object.values(settings.global.kinds).some((k) => (k?.channels.length ?? 0) > 0);
}

/**
 * The project setup checklist, all derived from data the web already fetches: repository URL, Definition of Done,
 * labels, a task template, GitHub connected, notifications configured, a first registered agent and a first done task.
 */
export function projectSetupSteps(input: ProjectSetupInput): SetupStep[] {
  const { project } = input;
  return [
    {
      id: 'repo',
      label: 'Set the repository URL',
      done: !!project.repoUrl?.trim() || !!project.githubRepo?.trim(),
      href: settingsHref(project.id, 'general'),
    },
    {
      id: 'dod',
      label: 'Write a Definition of Done',
      done: project.definitionOfDone.length > 0,
      href: settingsHref(project.id, 'dod'),
    },
    { id: 'labels', label: 'Add labels', done: (input.labelCount ?? 0) > 0, href: settingsHref(project.id, 'labels') },
    {
      id: 'template',
      label: 'Create a task template',
      done: (input.templateCount ?? 0) > 0,
      href: settingsHref(project.id, 'templates'),
    },
    {
      id: 'github',
      label: 'Connect GitHub',
      done: input.githubConfigured === true,
      href: settingsHref(project.id, 'github'),
    },
    {
      id: 'notifications',
      label: 'Configure notifications',
      done: notificationsConfigured(input.notificationSettings),
      href: '/settings/notifications',
    },
    { id: 'agent', label: 'Register the first agent', done: (input.agentCount ?? 0) > 0, href: '/agents' },
    {
      id: 'task',
      label: 'Finish the first task',
      done: (project.taskCounts?.done ?? 0) > 0,
      href: `/projects/${enc(project.id)}`,
    },
  ];
}

export interface ProfileSetupInput {
  me: { user: { email: string | null } | null } | undefined;
  notificationSettings?: Pick<MyNotificationSettings, 'global'> | undefined;
  /** Approved devices; undefined when the viewer cannot list devices (the step is left out). */
  deviceCount?: number | undefined;
}

/** The account checklist: e-mail set, notifications enabled and (admins, who can list devices) a device connected. */
export function profileSetupSteps(input: ProfileSetupInput): SetupStep[] {
  const steps: SetupStep[] = [
    { id: 'email', label: 'Add your e-mail', done: !!input.me?.user?.email?.trim(), href: '/users' },
    {
      id: 'notifications',
      label: 'Enable notifications',
      done: notificationsConfigured(input.notificationSettings),
      href: '/settings/notifications',
    },
  ];
  if (input.deviceCount !== undefined) {
    steps.push({ id: 'device', label: 'Connect a device', done: input.deviceCount > 0, href: '/devices' });
  }
  return steps;
}

export const setupDoneCount = (steps: readonly SetupStep[]): number => steps.filter((s) => s.done).length;

/** All steps done (an empty list counts as complete: nothing to show). */
export const setupComplete = (steps: readonly SetupStep[]): boolean => steps.every((s) => s.done);

/** The first step still open, or null. */
export const nextSetupStep = (steps: readonly SetupStep[]): SetupStep | null => steps.find((s) => !s.done) ?? null;

/** `aria-valuetext` of the bar: "3 of 8 done". */
export const setupValueText = (done: number, total: number): string => `${done} of ${total} done`;

/** Fill of the bar, 0..100. */
export const setupPercent = (done: number, total: number): number =>
  total <= 0 ? 0 : Math.min(100, Math.max(0, Math.round((done / total) * 100)));

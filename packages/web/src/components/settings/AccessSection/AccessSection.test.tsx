import { DEFAULT_PROJECT_GATES, type Project, type ProjectAccess, type ProjectMember, type User } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { AccessSection } from './AccessSection';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
  definitionOfDone: [],
  prKeyMatch: true,
  wipLimit: 0,
  reviewRequired: false,
  requireCriteria: false,
  gates: DEFAULT_PROJECT_GATES,
  visibility: 'open',
  prMergeAction: 'none',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const member = (extra: Partial<ProjectMember> = {}): ProjectMember => ({
  projectId: 'p1',
  userId: 'u1',
  userName: 'Anna',
  userRole: 'member',
  active: true,
  role: 'owner',
  createdAt: project.createdAt,
  updatedAt: project.createdAt,
  ...extra,
});

const access = (extra: Partial<ProjectAccess> = {}): ProjectAccess => ({
  projectId: 'p1',
  visibility: 'open',
  members: [],
  myRole: null,
  canManage: true,
  ...extra,
});

const user = (id: string, name: string): User => ({ id, name, role: 'member', deactivatedAt: null }) as User;

const render = (a: ProjectAccess, users: User[] = []) =>
  renderStatic(<AccessSection project={project} />, {
    data: [
      [keys.projectAccess('p1'), a],
      [keys.users(), users],
    ],
  });

describe('AccessSection', () => {
  it('is the #access section with the intro and the empty state for an open project', () => {
    const html = render(access());
    expect(html).toContain('id="access"');
    expect(html).toContain('>Access</h2>');
    expect(html).toContain('Open: everyone signed in to this board sees the project.');
    expect(html).toContain('No members yet. Members matter once the project is restricted; owners can manage access.');
  });

  it('lists members with the instance role and a project role select; the add-member form is there', () => {
    const html = render(
      access({ members: [member(), member({ userId: 'u2', userName: 'Bob', role: 'member', active: false })] }),
      [user('u3', 'Cleo')],
    );
    expect(html).toContain('Anna');
    expect(html).toContain('aria-label="Project role of Anna"');
    expect(html).toContain('aria-label="Remove Bob"');
    expect(html).toContain('Deactivated');
    expect(html).toContain('aria-label="User to add"');
    expect(html).not.toContain('No members yet');
  });

  it('Restricted is not selectable without an active owner: the select carries the "Add an owner first" tip', () => {
    expect(render(access())).toContain('data-tip="Add an owner first"');
    expect(render(access({ members: [member({ role: 'member' })] }))).toContain('data-tip="Add an owner first"');
    expect(render(access({ members: [member({ active: false })] }))).toContain('data-tip="Add an owner first"');
    expect(render(access({ members: [member()] }))).not.toContain('Add an owner first');
  });

  it('owner is disabled for a viewer member (tip on the role select)', () => {
    const html = render(
      access({ members: [member(), member({ userId: 'u2', userName: 'Vic', userRole: 'viewer', role: 'member' })] }),
    );
    expect(html).toContain('data-tip="Viewers cannot be owners"');
  });

  it('is read-only without canManage: no selects, no Remove, no add form', () => {
    const html = render(access({ canManage: false, visibility: 'restricted', members: [member()], myRole: 'member' }));
    expect(html).toContain('Restricted');
    expect(html).toContain('>Owner</span>');
    expect(html).not.toContain('role="combobox"');
    expect(html).not.toContain('>Remove<');
    expect(html).not.toContain('aria-label="Add member"');
  });
});

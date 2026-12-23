import type { Activity } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { activityTone, actorLabel, describeActivity } from './activity';

const row = (type: Activity['type'], payload: Record<string, unknown>): Activity => ({
  id: 'a',
  projectId: 'p',
  taskId: 't',
  subtaskId: null,
  agentId: null,
  agentName: null,
  userId: null,
  userName: null,
  type,
  payload,
  createdAt: '2026-10-08T00:00:00.000Z',
});

describe('describeActivity (GitHub)', () => {
  it('describes import, export and unlink', () => {
    expect(
      describeActivity(row('task.created', { title: 'Fix', subtaskCount: 0, externalRef: 'github:octo/demo#3' })),
    ).toBe('imported task "Fix" from octo/demo#3');
    expect(describeActivity(row('task.linked', { externalRef: 'github:octo/demo#4', via: 'export' }))).toBe(
      'created GitHub issue octo/demo#4',
    );
    expect(describeActivity(row('task.unlinked', { externalRef: 'github:octo/demo#4' }))).toBe('unlinked octo/demo#4');
    expect(describeActivity(row('task.created', { title: 'Plain', subtaskCount: 0 }))).toBe('created task "Plain"');
  });
});

describe('describeActivity (links)', () => {
  it('counts files, commits and PRs', () => {
    expect(
      describeActivity(
        row('links.changed', {
          subtaskId: null,
          added: { files: [], commits: ['abc1234'], prs: ['u'] },
          removed: { files: [], commits: [] },
        }),
      ),
    ).toBe('linked 1 commit, 1 PR');
    expect(
      describeActivity(
        row('links.changed', {
          subtaskId: null,
          added: { files: [], commits: [] },
          removed: { files: [], commits: [], prs: ['a', 'b'] },
        }),
      ),
    ).toBe('unlinked 2 PRs');
  });
});

describe('describeActivity (subtask effort)', () => {
  it('describes a recorded and a cleared effort; other subtask updates are unchanged', () => {
    const effort = {
      seconds: 754,
      inputTokens: 30_000,
      outputTokens: 4_000,
      measuredAt: '2026-10-09T10:00:00.000Z',
      agentId: 'a1',
    };
    expect(describeActivity(row('subtask.updated', { changed: ['effort'], effort }))).toBe(
      'recorded effort 12m · 34k tok',
    );
    expect(describeActivity(row('subtask.updated', { changed: ['effort'], effort: null }))).toBe('cleared the effort');
    expect(describeActivity(row('subtask.updated', { changed: ['effort'] }))).toBe('updated subtask (effort)');
    expect(describeActivity(row('subtask.updated', { changed: ['title'] }))).toBe('updated subtask (title)');
  });
});

describe('describeActivity (priority and WIP limit)', () => {
  it('names the changed priority / wipLimit fields; task.created reads the same with a priority', () => {
    expect(describeActivity(row('task.updated', { changed: ['priority'] }))).toBe('updated task (priority)');
    expect(describeActivity(row('project.updated', { changed: ['wipLimit'] }))).toBe('updated the project (wipLimit)');
    expect(
      describeActivity(row('task.created', { title: 'Plain', subtaskCount: 0, status: 'todo', priority: 'p0' })),
    ).toBe('created task "Plain"');
  });
});

describe('describeActivity (milestones)', () => {
  it('describes create, update and delete', () => {
    expect(describeActivity(row('milestone.created', { name: 'v1.0' }))).toBe('created milestone "v1.0"');
    expect(describeActivity(row('milestone.created', { name: 'v1.0', dueDate: '2026-12-01' }))).toBe(
      'created milestone "v1.0" (due 2026-12-01)',
    );
    expect(describeActivity(row('milestone.updated', { name: 'v1.0', changed: ['name', 'dueDate'] }))).toBe(
      'updated milestone "v1.0" (name, dueDate)',
    );
    expect(describeActivity(row('milestone.deleted', { name: 'v1.0', detachedTasks: 0 }))).toBe(
      'deleted milestone "v1.0"',
    );
    expect(describeActivity(row('milestone.deleted', { name: 'v1.0', detachedTasks: 2 }))).toBe(
      'deleted milestone "v1.0" (2 tasks left without one)',
    );
  });
});

describe('describeActivity (sprints)', () => {
  it('describes create, update, start, complete and delete', () => {
    expect(
      describeActivity(row('sprint.created', { name: 'S1', startDate: '2026-10-13', endDate: '2026-10-26' })),
    ).toBe('created sprint "S1" (2026-10-13 to 2026-10-26)');
    expect(describeActivity(row('sprint.updated', { name: 'S1', changed: ['goal'] }))).toBe(
      'updated sprint "S1" (goal)',
    );
    expect(describeActivity(row('sprint.started', { name: 'S1' }))).toBe('started sprint "S1"');
    const stats = (over: Record<string, unknown>) => ({
      total: 5,
      done: 3,
      carriedOver: 2,
      openTasks: 'backlog',
      ...over,
    });
    expect(describeActivity(row('sprint.completed', { name: 'S1', stats: stats({}) }))).toBe(
      'completed sprint "S1" (3/5 tasks done, 2 open tasks moved to the backlog)',
    );
    expect(describeActivity(row('sprint.completed', { name: 'S1', stats: stats({ openTasks: 'keep' }) }))).toBe(
      'completed sprint "S1" (3/5 tasks done, 2 open tasks kept)',
    );
    expect(
      describeActivity(row('sprint.completed', { name: 'S1', stats: stats({ openTasks: 'move' }), toSprint: 'S2' })),
    ).toBe('completed sprint "S1" (3/5 tasks done, 2 open tasks moved to "S2")');
    expect(describeActivity(row('sprint.completed', { name: 'S1', stats: stats({ done: 5, carriedOver: 0 }) }))).toBe(
      'completed sprint "S1" (5/5 tasks done)',
    );
    expect(describeActivity(row('sprint.deleted', { name: 'S1', detachedTasks: 0 }))).toBe('deleted sprint "S1"');
    expect(describeActivity(row('sprint.deleted', { name: 'S1', detachedTasks: 1 }))).toBe(
      'deleted sprint "S1" (1 task moved to the backlog)',
    );
  });
});

describe('describeActivity (decisions)', () => {
  const adr = { number: 3, title: 'Use SQLite' };

  it('describes proposed, accepted, rejected, superseded and updated decisions', () => {
    expect(describeActivity(row('decision.proposed', adr))).toBe('proposed ADR-3 "Use SQLite"');
    expect(describeActivity(row('decision.proposed', { ...adr, supersedes: 1 }))).toBe(
      'proposed ADR-3 "Use SQLite" (supersedes ADR-1)',
    );
    expect(describeActivity(row('decision.accepted', adr))).toBe('accepted ADR-3 "Use SQLite"');
    expect(describeActivity(row('decision.accepted', { ...adr, created: true }))).toBe(
      'recorded ADR-3 "Use SQLite" as accepted',
    );
    expect(describeActivity(row('decision.rejected', adr))).toBe('rejected ADR-3 "Use SQLite"');
    expect(describeActivity(row('decision.superseded', { ...adr, byNumber: 5 }))).toBe(
      'ADR-3 "Use SQLite" superseded by ADR-5',
    );
    expect(describeActivity(row('decision.revoked', adr))).toBe('revoked ADR-3 "Use SQLite"');
    expect(describeActivity(row('decision.voted', { ...adr, vote: 'for', previous: null }))).toBe(
      'voted for ADR-3 "Use SQLite"',
    );
    expect(describeActivity(row('decision.voted', { ...adr, vote: 'against', previous: 'for' }))).toBe(
      'voted against ADR-3 "Use SQLite"',
    );
    expect(describeActivity(row('decision.voted', { ...adr, vote: null, previous: 'for' }))).toBe(
      'withdrew the vote on ADR-3 "Use SQLite"',
    );
    expect(describeActivity(row('decision.updated', { ...adr, changed: ['title', 'decision'] }))).toBe(
      'updated ADR-3 "Use SQLite" (title, decision)',
    );
  });

  it('tolerates a payload without number, title or changed fields', () => {
    expect(describeActivity(row('decision.rejected', {}))).toBe('rejected ADR-? ""');
    expect(describeActivity(row('decision.updated', adr))).toBe('updated ADR-3 "Use SQLite" (fields)');
  });
});

describe('describeActivity (views)', () => {
  it('describes view create, update and delete', () => {
    expect(describeActivity(row('view.created', { name: 'Urgent', tab: 'list', isDefault: false }))).toBe(
      'saved view "Urgent"',
    );
    expect(describeActivity(row('view.created', { name: 'Mine', tab: 'board', isDefault: true }))).toBe(
      'saved view "Mine" (default)',
    );
    expect(describeActivity(row('view.updated', { name: 'P0', changed: ['name', 'isDefault'] }))).toBe(
      'updated view "P0" (name, isDefault)',
    );
    expect(describeActivity(row('view.deleted', { name: 'Old' }))).toBe('deleted view "Old"');
  });
});

describe('describeActivity (labels)', () => {
  it('describes label create, update and delete', () => {
    expect(describeActivity(row('label.created', { name: 'bug', color: 'red' }))).toBe('created label "bug"');
    expect(describeActivity(row('label.updated', { name: 'Defect', changed: ['name', 'color'] }))).toBe(
      'updated label "Defect" (name, color)',
    );
    expect(describeActivity(row('label.deleted', { name: 'bug', detachedTasks: 0 }))).toBe('deleted label "bug"');
    expect(describeActivity(row('label.deleted', { name: 'bug', detachedTasks: 3 }))).toBe(
      'deleted label "bug" (removed from 3 tasks)',
    );
  });

  it('describes a task.updated labels diff, alone or after other changed fields', () => {
    expect(
      describeActivity(
        row('task.updated', { changed: ['labels'], labels: { added: ['api'], removed: ['ui', 'docs'] } }),
      ),
    ).toBe('added label "api", removed labels "ui", "docs"');
    expect(
      describeActivity(
        row('task.updated', { changed: ['title', 'labels'], labels: { added: ['a', 'b'], removed: [] } }),
      ),
    ).toBe('updated task (title); added labels "a", "b"');
    expect(describeActivity(row('task.updated', { changed: ['title'] }))).toBe('updated task (title)');
  });
});

describe('describeActivity (review)', () => {
  it('describes a passed and a failed review', () => {
    const pass = { verdict: 'pass', sha: 'abc1234', focus: 'security', model: 'opus', confirmed: 0, filed: 0 };
    expect(describeActivity(row('task.review_recorded', pass))).toBe('review passed on abc1234 (security, opus)');
    const fail = { verdict: 'fail', sha: 'abc1234', focus: 'any', model: 'sonnet', confirmed: 2, filed: 2 };
    expect(describeActivity(row('task.review_recorded', fail))).toBe('review failed on abc1234: 2 confirmed');
  });
});

describe('describeActivity (gates)', () => {
  it('describes a passed and a failed gate check', () => {
    expect(describeActivity(row('task.gate_checked', { ok: true, sha: 'abc1234', failed: [] }))).toBe(
      'gates passed on abc1234',
    );
    expect(describeActivity(row('task.gate_checked', { ok: false, sha: 'abc1234', failed: ['size', 'build'] }))).toBe(
      'gates failed on abc1234: size, build',
    );
  });
});

describe('describeActivity (soft delete)', () => {
  it('describes trash, restore and purge entries', () => {
    expect(describeActivity(row('task.deleted', { title: 'Old' }))).toBe('moved task "Old" to the trash');
    expect(describeActivity(row('task.restored', { title: 'Old' }))).toBe('restored task "Old"');
    expect(describeActivity(row('subtask.deleted', { title: 'Step' }))).toBe('moved subtask "Step" to the trash');
    expect(describeActivity(row('subtask.restored', { title: 'Step' }))).toBe('restored subtask "Step"');
    expect(describeActivity(row('trash.purged', { tasks: 2, subtasks: 1, olderThanDays: 30 }))).toBe(
      'purged 2 tasks and 1 subtask from the trash',
    );
    expect(actorLabel(row('trash.purged', { tasks: 0, subtasks: 0 }))).toBe('AWM');
    expect(actorLabel(row('task.restored', { title: 'Old' }))).toBe('You');
    expect(actorLabel({ ...row('task.restored', { title: 'Old' }), userId: 'u1', userName: 'Ola' })).toBe('Ola');
  });
});

const toneRow = (type: Activity['type'], payload: Record<string, unknown> = {}) => ({ type, payload });

describe('activityTone', () => {
  it('questions are purple', () => {
    expect(activityTone(toneRow('question.asked', { question: 'Skip?' }))).toBe('purple');
    expect(activityTone(toneRow('question.answered', { answer: 'yes' }))).toBe('purple');
  });

  it('status changes follow the target status: done green, blocked amber, in progress blue, todo neutral', () => {
    expect(activityTone(toneRow('task.status_changed', { from: 'in_progress', to: 'done' }))).toBe('green');
    expect(activityTone(toneRow('task.status_changed', { from: 'in_progress', to: 'blocked' }))).toBe('amber');
    expect(activityTone(toneRow('task.status_changed', { from: 'todo', to: 'in_progress' }))).toBe('accent');
    expect(activityTone(toneRow('task.status_changed', { from: 'done', to: 'todo' }))).toBe('neutral');
    expect(activityTone(toneRow('subtask.status_changed', { from: 'in_progress', to: 'done' }))).toBe('green');
    expect(activityTone(toneRow('subtask.status_changed', { from: 'todo', to: 'blocked' }))).toBe('amber');
  });

  it('claims and subtask work are blue', () => {
    expect(activityTone(toneRow('task.claimed'))).toBe('accent');
    expect(activityTone(toneRow('subtask.created', { title: 'x' }))).toBe('accent');
    expect(activityTone(toneRow('subtask.updated', { changed: ['title'] }))).toBe('accent');
  });

  it('everything else is neutral', () => {
    expect(activityTone(toneRow('note.added', { text: 'hi' }))).toBe('neutral');
    expect(activityTone(toneRow('task.created', { title: 'x' }))).toBe('neutral');
    expect(activityTone(toneRow('task.updated', { changed: ['title'] }))).toBe('neutral');
    expect(activityTone(toneRow('question.cancelled'))).toBe('neutral');
    expect(activityTone(toneRow('links.changed'))).toBe('neutral');
  });
});

describe('describeActivity (comments)', () => {
  it('labels added / edited / deleted / mentioned', () => {
    expect(describeActivity(row('comment.added', { commentId: 'c1', excerpt: 'Looks good', mentions: [] }))).toBe(
      'commented: "Looks good"',
    );
    expect(describeActivity(row('comment.edited', { commentId: 'c1', excerpt: 'Fixed', addedMentions: [] }))).toBe(
      'edited a comment: "Fixed"',
    );
    expect(describeActivity(row('comment.deleted', { commentId: 'c1', byAdmin: false }))).toBe('deleted a comment');
    expect(
      describeActivity(row('comment.added', { commentId: 'c2', excerpt: 'Yes', mentions: [], parentCommentId: 'c1' })),
    ).toBe('replied: "Yes"');
    expect(
      describeActivity(row('reaction.toggled', { targetKind: 'comment', targetId: 'c1', emoji: '👍', added: true })),
    ).toBe('reacted 👍 to a comment');
    expect(
      describeActivity(row('reaction.toggled', { targetKind: 'message', targetId: 'm1', emoji: '👀', added: false })),
    ).toBe('removed the reaction 👀 from a message');
    expect(describeActivity(row('comment.deleted', { commentId: 'c1', byAdmin: true }))).toBe(
      'deleted a comment (as admin)',
    );
    expect(
      describeActivity(
        row('comment.mentioned', {
          commentId: 'c1',
          excerpt: 'hi',
          mentions: [
            { kind: 'user', id: 'u1', name: 'ola' },
            { kind: 'agent', id: 'a1', name: 'bot' },
          ],
        }),
      ),
    ).toBe('mentioned @ola, @bot');
  });
});

describe('describeActivity (documents)', () => {
  it('names the attached / deleted document', () => {
    expect(describeActivity(row('document.attached', { name: 'spec.md', version: 1, subtaskId: null }))).toBe(
      'attached document "spec.md"',
    );
    expect(describeActivity(row('document.attached', { name: 'spec.md', version: 3, subtaskId: 's1' }))).toBe(
      'attached document "spec.md" (v3) to a subtask',
    );
    expect(describeActivity(row('document.deleted', { name: 'spec.md' }))).toBe('deleted document "spec.md"');
  });
});

describe('describeActivity (recurring tasks)', () => {
  it('describes schedule create, update and delete', () => {
    expect(
      describeActivity(row('schedule.created', { name: 'Deps', cron: '0 9 * * 1', timezone: 'UTC', enabled: true })),
    ).toBe('created schedule "Deps" (0 9 * * 1)');
    expect(describeActivity(row('schedule.created', { name: 'Deps', cron: '@daily', timezone: 'Europe/Warsaw' }))).toBe(
      'created schedule "Deps" (@daily Europe/Warsaw)',
    );
    expect(describeActivity(row('schedule.updated', { name: 'Deps', changed: ['cron', 'enabled'] }))).toBe(
      'updated schedule "Deps" (cron, enabled)',
    );
    expect(describeActivity(row('schedule.deleted', { name: 'Deps' }))).toBe('deleted schedule "Deps"');
    const disabled = row('schedule.disabled', { name: 'Deps', failures: 10, error: 'boom' });
    expect(describeActivity(disabled)).toBe('disabled schedule "Deps" after 10 failed runs: boom');
    expect(actorLabel(disabled)).toBe('AWM');
  });

  it('names the schedule of a created task; a scheduled run is by AWM, "run now" by its actor', () => {
    const auto = row('task.created', {
      title: 'Deps 2026-10-12',
      subtaskCount: 0,
      scheduleId: 's',
      schedule: 'Deps',
      scheduleRun: 'auto',
    });
    expect(describeActivity(auto)).toBe('created task "Deps 2026-10-12" (schedule "Deps")');
    expect(actorLabel(auto)).toBe('AWM');
    const manual = row('task.created', {
      title: 'Deps 2026-10-09',
      subtaskCount: 0,
      scheduleId: 's',
      schedule: 'Deps',
      scheduleRun: 'manual',
    });
    expect(describeActivity(manual)).toBe('created task "Deps 2026-10-09" (schedule "Deps", run now)');
    expect(actorLabel(manual)).toBe('You');
  });
});

describe('describeActivity (board review)', () => {
  it('describes review.run (scheduled by AWM, run now by its actor) and review.disabled', () => {
    const counts = {
      stale_in_progress: 2,
      thin_todo: 1,
      duplicate_title: 0,
      orphaned: 0,
      old_question: 0,
      overdue_milestone: 0,
    };
    const auto = row('review.run', { total: 3, counts, scheduleRun: 'auto' });
    expect(describeActivity(auto)).toBe('ran the board review (3 findings)');
    expect(actorLabel(auto)).toBe('AWM');
    const manual = row('review.run', { total: 0, counts, scheduleRun: 'manual' });
    expect(describeActivity(manual)).toBe('ran the board review (no findings)');
    expect(actorLabel(manual)).toBe('You');
    const disabled = row('review.disabled', { failures: 10, error: 'boom' });
    expect(describeActivity(disabled)).toBe('turned off the board review schedule after 10 failed runs: boom');
    expect(actorLabel(disabled)).toBe('AWM');
  });
});

describe('describeActivity (time travel)', () => {
  it('describes project.restored and marks the rows a restore wrote', () => {
    const at = '2026-10-08T12:00:00.000Z';
    expect(describeActivity(row('project.restored', { at, changes: 3, backupPath: '/b/awm-pre-restore.db' }))).toBe(
      `restored the board to ${new Date(at).toLocaleString()} (3 changes; backup /b/awm-pre-restore.db)`,
    );
    expect(actorLabel(row('project.restored', { at, changes: 1 }))).toBe('You');
    expect(describeActivity(row('task.restored', { title: 'A', via: 'restore' }))).toBe(
      'restored task "A" (board restore)',
    );
    expect(describeActivity(row('task.linked', { externalRef: 'github:octo/demo#4', via: 'export' }))).not.toContain(
      'board restore',
    );
  });
});

describe('describeActivity (criteria)', () => {
  it('describes added, ticked, unticked, edited and removed criteria', () => {
    expect(describeActivity(row('criterion.added', { text: 'Works' }))).toBe('added criterion "Works"');
    expect(describeActivity(row('criterion.updated', { text: 'Works', changed: ['done'], done: true }))).toBe(
      'ticked criterion "Works"',
    );
    expect(describeActivity(row('criterion.updated', { text: 'Works', changed: ['done'], done: false }))).toBe(
      'unticked criterion "Works"',
    );
    expect(describeActivity(row('criterion.updated', { text: 'Works', changed: ['text'] }))).toBe(
      'edited criterion "Works"',
    );
    expect(describeActivity(row('criterion.removed', { text: 'Works' }))).toBe('removed criterion "Works"');
  });
});

describe('describeActivity (pr.linked)', () => {
  it('names the PR, the key and where it matched', () => {
    expect(
      describeActivity(row('pr.linked', { url: 'u', number: 12, matchedKey: 'AWM-12', matchedIn: 'branch' })),
    ).toBe('PR #12 linked by key AWM-12 (branch)');
    expect(describeActivity(row('pr.linked', { url: 'https://x/pull/3', number: 0 }))).toBe(
      'PR https://x/pull/3 linked',
    );
  });
});

describe('describeActivity (relations)', () => {
  const ch = (title: string, relation: string) => ({ taskId: 'x', title, relation });
  it('describes a single change', () => {
    expect(describeActivity(row('task.relations_changed', { added: [ch('Twin', 'duplicates')], removed: [] }))).toBe(
      'marked as duplicate of "Twin"',
    );
    expect(
      describeActivity(
        row('task.relations_changed', { added: [ch('Twin', 'duplicatedBy')], removed: [], mirror: true }),
      ),
    ).toBe('"Twin" marked as a duplicate of this task');
    expect(describeActivity(row('task.relations_changed', { added: [ch('Twin', 'relates')], removed: [] }))).toBe(
      'related to "Twin"',
    );
    expect(describeActivity(row('task.relations_changed', { added: [], removed: [ch('Twin', 'relates')] }))).toBe(
      'removed relation to "Twin"',
    );
  });
  it('summarises several changes', () => {
    expect(
      describeActivity(
        row('task.relations_changed', {
          added: [ch('A', 'relates'), ch('B', 'relates')],
          removed: [ch('C', 'relates')],
        }),
      ),
    ).toBe('added 2 relations, removed 1');
  });
});

describe('describeActivity (project access)', () => {
  it('describes member and visibility changes', () => {
    expect(describeActivity(row('project.member_added', { userId: 'u', userName: 'Alice', role: 'owner' }))).toBe(
      'added Alice as owner',
    );
    expect(describeActivity(row('project.member_removed', { userId: 'u', userName: 'Alice', role: 'member' }))).toBe(
      'removed Alice (member)',
    );
    expect(
      describeActivity(
        row('project.member_role_changed', { userId: 'u', userName: 'Alice', from: 'member', to: 'owner' }),
      ),
    ).toBe('changed Alice from member to owner');
    expect(describeActivity(row('project.visibility_changed', { from: 'open', to: 'restricted' }))).toBe(
      'made the project restricted',
    );
    expect(describeActivity(row('project.visibility_changed', { from: 'restricted', to: 'open' }))).toBe(
      'made the project open',
    );
  });
});

describe('describeActivity (invites)', () => {
  it('describes invites and accepted invites', () => {
    expect(describeActivity(row('user.invited', { inviteId: 'i', role: 'viewer', email: 'ola@example.com' }))).toBe(
      'invited ola@example.com as viewer',
    );
    expect(describeActivity(row('user.invited', { inviteId: 'i', role: 'member', email: null }))).toBe(
      'invited someone as member',
    );
    expect(describeActivity(row('invite.accepted', { inviteId: 'i', userId: 'u', userName: 'Ola' }))).toBe(
      'Ola accepted the invite',
    );
  });
});

describe('describeActivity (custom fields)', () => {
  it('describes field create, update, archive and delete', () => {
    expect(describeActivity(row('field.created', { name: 'Severity', type: 'multi_choice' }))).toBe(
      'created multi-choice field "Severity"',
    );
    expect(describeActivity(row('field.updated', { name: 'Severity', changed: ['name', 'onCard'] }))).toBe(
      'updated field "Severity" (name, onCard)',
    );
    expect(describeActivity(row('field.updated', { name: 'Severity', changed: ['archived'], archived: true }))).toBe(
      'archived field "Severity"',
    );
    expect(describeActivity(row('field.updated', { name: 'Severity', changed: ['archived'], archived: false }))).toBe(
      'unarchived field "Severity"',
    );
    expect(
      describeActivity(
        row('field.updated', { name: 'Severity', changed: ['options'], removedOptions: 2, detachedTasks: 3 }),
      ),
    ).toBe('updated field "Severity" (options); removed 2 options, cleared 3 tasks');
    expect(describeActivity(row('field.deleted', { name: 'Severity', type: 'choice', valueCount: 4 }))).toBe(
      'deleted field "Severity" and 4 values',
    );
    expect(describeActivity(row('field.deleted', { name: 'Severity', type: 'choice', valueCount: 0 }))).toBe(
      'deleted field "Severity"',
    );
  });

  it('describes a task.updated fields diff', () => {
    expect(
      describeActivity(
        row('task.updated', {
          changed: ['fields'],
          fields: { Severity: { from: null, to: 'high' }, Due: { from: '2026-10-01', to: null } },
        }),
      ),
    ).toBe('set Severity to high, cleared Due');
    expect(
      describeActivity(
        row('task.updated', { changed: ['title', 'fields'], fields: { Areas: { from: [], to: ['api', 'ui'] } } }),
      ),
    ).toBe('updated task (title); set Areas to api, ui');
    expect(
      describeActivity(
        row('task.updated', {
          changed: ['labels', 'fields'],
          labels: { added: ['a'], removed: [] },
          fields: { Done: { from: null, to: true } },
        }),
      ),
    ).toBe('added label "a"; set Done to Yes');
  });

  it('describes the due scanner rows and shows them as AWM', () => {
    const soon = row('task.due_soon', { dueDate: '2026-10-15', daysLeft: 2 });
    expect(describeActivity(soon)).toMatch(/^due soon: due [A-Z][a-z]{2} 15/);
    expect(describeActivity(row('task.due_soon', { dueDate: '2026-10-15', daysLeft: 0 }))).toBe('due soon: due today');
    expect(describeActivity(row('task.due_soon', { dueDate: '2026-10-15', daysLeft: 1 }))).toBe(
      'due soon: due tomorrow',
    );
    expect(describeActivity(row('task.overdue', { dueDate: '2026-10-12', daysOverdue: 3 }))).toMatch(
      /^overdue: 3 days past due \(Oct 12/,
    );
    expect(actorLabel(soon)).toBe('AWM');
    expect(actorLabel(row('task.overdue', { dueDate: '2026-10-12', daysOverdue: 1 }))).toBe('AWM');
    expect(activityTone(soon)).toBe('amber');
  });
});

describe('describeActivity (workers)', () => {
  it('describes the worker lifecycle with attempt, phase change and outcome', () => {
    expect(describeActivity(row('worker.started', { host: 'box', slot: 2 }))).toBe('started worker on box (slot 2)');
    expect(describeActivity(row('worker.phase', { phase: 'gates', from: 'agent', attempt: 2 }))).toBe(
      'worker attempt 2: agent → gates',
    );
    expect(
      describeActivity(row('worker.run_finished', { outcome: 'in_review', attempt: 1, prUrl: 'https://x/pr/1' })),
    ).toBe('worker run 1 finished: in_review (https://x/pr/1)');
    expect(
      describeActivity(row('worker.run_finished', { outcome: 'failed', attempt: 3, escalated: true, error: 'boom' })),
    ).toBe('worker run 3 finished: failed, escalated: boom');
  });
});

describe('describeActivity (backups)', () => {
  it('describes backup.completed and backup.failed as AWM rows', () => {
    expect(
      describeActivity(
        row('backup.completed', { file: 'a.db', bytes: 12_900_000, durationMs: 5, pruned: 2, copied: '/mnt/nas' }),
      ),
    ).toBe('backed up the database (12 MB; pruned 2; copied to /mnt/nas)');
    expect(describeActivity(row('backup.completed', { file: 'a.db', bytes: 2048, durationMs: 5, pruned: 0 }))).toBe(
      'backed up the database (2 KB)',
    );
    expect(describeActivity(row('backup.failed', { stage: 'copy', error: 'no route' }))).toBe(
      'database backup failed at copy: no route',
    );
    expect(actorLabel(row('backup.failed', { stage: 'backup', error: 'x' }))).toBe('AWM');
  });
});

describe('describeActivity (release)', () => {
  it('says why an automatic release happened', () => {
    expect(describeActivity(row('task.released', {}))).toBe('released the task');
    expect(describeActivity(row('task.released', { reason: 'stale', unassignDays: 3 }))).toBe(
      'was unassigned automatically (agent stale for over 3 days)',
    );
  });
});

describe('describeActivity: park', () => {
  const at = (type: string, payload: Record<string, unknown>) =>
    describeActivity({ type, payload } as unknown as Parameters<typeof describeActivity>[0]);

  it('labels task.parked and task.unparked', () => {
    expect(at('task.parked', { kind: 'command', target: 'tests' })).toBe('parked, waiting for command: tests');
    expect(at('task.unparked', { reason: 'wait_ended', waitedSec: 5 })).toBe('stopped waiting');
  });
});

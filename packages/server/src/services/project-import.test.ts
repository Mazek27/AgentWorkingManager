import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXPORT_VERSION, ExportEnvelopeSchema, IMPORT_MAX_TASKS, type ExportEnvelope, type ImportRequest, type ServerEvent } from '@awm/shared';
import { importedCommentBody } from './project-import.js';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];
let events: ServerEvent[];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  svc = createServices(opened.db, bus);
  events = [];
  bus.subscribe((e) => events.push(e));
});
afterEach(() => sqlite.close());

const envelope = (tasks: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ format: 'awm-export', version: EXPORT_VERSION, labels: [], milestones: [], tasks, ...extra });

const req = (content: string, dryRun: boolean, options: ImportRequest['options'] = {}): ImportRequest => ({
  source: 'awm-json',
  content,
  dryRun,
  options,
});

const exportOf = (projectId: string): ExportEnvelope =>
  ExportEnvelopeSchema.parse(JSON.parse(svc.projectExport.render(projectId, 'json', { documents: true })));

const target = () => svc.projects.getOrCreateByName('target');

/** Board A with everything the export carries. */
function seedSource() {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'source' });
  svc.labels.create(project.id, { name: 'bug', color: 'red' });
  svc.labels.create(project.id, { name: 'ui', color: 'teal' });
  svc.milestones.create(project.id, { name: 'v1', description: 'first', dueDate: '2026-12-01' });
  const a = svc.tasks.create({ projectId: project.id, title: 'A open', labels: ['bug', 'ui'], milestone: 'v1', estimate: 'M', priority: 'p1', description: 'desc A' });
  const subs = svc.subtasks.add(a.id, { titles: [{ title: 'one', estimate: 'S', model: 'sonnet' }, 'two'] });
  svc.subtasks.update(subs[0]!.id, { status: 'done', notes: 'sub notes', files: ['src/x.ts'], commits: ['abcdef1'] });
  svc.tasks.addNote(a.id, { text: 'task entry' }, { agentId: agent.id });
  svc.tasks.addNote(a.id, { text: 'sub entry', subtaskId: subs[1]!.id }, { agentId: agent.id });
  svc.tasks.update(a.id, { notes: 'task notes', summary: { changed: 'did it', remaining: 'nothing' }, files: ['a.ts'], commits: ['1234567'], prs: ['https://github.com/o/r/pull/1'] });
  svc.documents.attach(a.id, { name: 'spec.md', content: '# spec' });
  const b = svc.tasks.create({ projectId: project.id, title: 'B done', status: 'done', blockedBy: [a.id] });
  const c = svc.tasks.create({ projectId: project.id, title: 'C archived', status: 'done' });
  svc.tasks.update(c.id, { archived: true });
  svc.tasks.create({ projectId: project.id, title: 'D blocked', status: 'blocked', blockedBy: [a.id, b.id] });
  return { agent, project, a, b, c };
}

/** An export without the board-specific parts (ids, times, positions, assignee) and with refs replaced by titles. */
function normalised(env: ExportEnvelope) {
  const titleOf = new Map(env.tasks.map((t) => [t.ref, t.title]));
  return {
    labels: env.labels,
    milestones: env.milestones,
    counts: env.counts,
    relations: (env.relations ?? []).map((r) => ({ from: titleOf.get(r.from), to: titleOf.get(r.to), kind: r.kind })),
    tasks: env.tasks.map(({ ref: _r, key: _k, position: _p, createdAt: _c, updatedAt: _u, completedAt, assignee: _a, noteEntries, blockedBy, parentRef, ...t }) => ({
      ...t,
      parentRef: parentRef ? titleOf.get(parentRef) : null,
      completed: completedAt !== null,
      blockedBy: (blockedBy ?? []).map((r) => titleOf.get(r)),
      noteEntries: (noteEntries ?? []).map(({ createdAt: _t, ...e }) => e),
    })),
  };
}

describe('importedCommentBody', () => {
  it('prefixes author and UTC date; degrades when one is missing', () => {
    const b = (author: string | null, createdAt: string | null) => importedCommentBody({ body: 'hi', author, createdAt }).body;
    expect(b('alice', '2026-03-04T23:59:00.000Z')).toBe('**alice, 2026-03-04:**\n\nhi');
    expect(b(null, '2026-03-04T10:00:00.000Z')).toBe('**2026-03-04:**\n\nhi');
    expect(b('alice', 'garbage')).toBe('**alice:**\n\nhi');
    expect(b('alice', null)).toBe('**alice:**\n\nhi');
    expect(b(null, null)).toBe('hi');
  });
  it('cuts to the comment limit and reports it', () => {
    const r = importedCommentBody({ body: 'x'.repeat(30_000), author: 'a', createdAt: null });
    expect(r.cut).toBe(true);
    expect(r.body).toHaveLength(20_000);
  });
});

describe('projectImport comments', () => {
  it('round-trips comments with prefixes in order; importer is the author; no mentions, DMs or comment activity', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'source' });
    const other = svc.agents.register({ name: 'bobby', project: 'target' }).agent;
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.create({ projectId: project.id, title: 'No comments' });
    svc.comments.add(t.id, { body: 'first' }, { agentId: agent.id });
    svc.comments.add(t.id, { body: 'second @bobby' }, { agentId: agent.id });
    const exported = exportOf(project.id);
    const dest = target();
    const importer = svc.agents.register({ name: 'importer', project: 'target' }).agent;
    events.length = 0;
    const dmsBefore = (sqlite.prepare('select count(*) n from messages').get() as { n: number }).n;
    const res = svc.projectImport.run(dest.id, req(JSON.stringify(exported), false), { agentId: importer.id });
    expect(res.ok).toBe(true);
    const back = exportOf(dest.id).tasks.find((x) => x.title === 'T')!;
    const day = (iso: string) => iso.slice(0, 10);
    const orig = exported.tasks.find((x) => x.title === 'T')!.comments!;
    expect(back.comments!.map((c) => c.body)).toEqual([
      `**alice, ${day(orig[0]!.createdAt)}:**\n\nfirst`,
      `**alice, ${day(orig[1]!.createdAt)}:**\n\nsecond @bobby`,
    ]);
    expect(back.comments!.every((c) => c.author === 'importer')).toBe(true);
    expect(sqlite.prepare('select count(*) n from comment_mentions').get()).toEqual({ n: 0 });
    expect(sqlite.prepare("select count(*) n from activity where project_id = ? and type like 'comment.%'").get(dest.id)).toEqual({ n: 0 });
    expect((sqlite.prepare('select count(*) n from messages').get() as { n: number }).n).toBe(dmsBefore);
    void other;
    expect(events.filter((e) => e.type === 'comment.changed')).toHaveLength(1);
    const imported = sqlite.prepare("select payload from activity where project_id = ? and type = 'project.imported'").get(dest.id) as { payload: string };
    expect(JSON.parse(imported.payload)).toMatchObject({ comments: 2 });
  });

  it('a dry run writes nothing; empty comments are dropped with a warning; no comments key without comments', () => {
    const dest = target();
    const file = envelope([
      { ref: 'a', title: 'A', status: 'todo', comments: [{ body: 'keep', author: null, createdAt: 'nope' }, { body: '   ', author: 'x', createdAt: '2026-01-01T00:00:00.000Z' }] },
    ]);
    const dry = svc.projectImport.run(dest.id, req(file, true));
    expect(dry.warnings.map((w) => w.message)).toContain('1 empty comment dropped');
    expect(sqlite.prepare('select count(*) n from task_comments').get()).toEqual({ n: 0 });
    svc.projectImport.run(dest.id, req(file, false));
    expect(sqlite.prepare('select body from task_comments').all()).toEqual([{ body: 'keep' }]);
    const dest2 = svc.projects.getOrCreateByName('plain');
    svc.projectImport.run(dest2.id, req(envelope([{ ref: 'a', title: 'A', status: 'todo' }]), false));
    const rec = sqlite.prepare("select payload from activity where project_id = ? and type = 'project.imported'").get(dest2.id) as { payload: string };
    expect(JSON.parse(rec.payload)).not.toHaveProperty('comments');
  });
});

describe('projectImport awm-json', () => {
  it('round-trips parent, due date and relations; keys are not copied', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'source' });
    const epic = svc.tasks.create({ projectId: project.id, title: 'Epic' });
    const child = svc.tasks.create({ projectId: project.id, title: 'Child', parentId: epic.id, dueDate: '2026-11-05' });
    const dup = svc.tasks.create({ projectId: project.id, title: 'Dup' });
    svc.relations.link(child.id, { kind: 'relates', targets: [epic.id] });
    svc.relations.link(dup.id, { kind: 'duplicates', targets: [child.id] });
    const exported = exportOf(project.id);
    expect(exported.project?.key).toBeTruthy();
    expect(exported.relations).toHaveLength(2);
    const dest = target();
    const result = svc.projectImport.run(dest.id, req(JSON.stringify(exported), false));
    expect(result).toMatchObject({ ok: true, counts: { parentLinks: 1, relationEdges: 2 } });
    expect(result.warnings).toEqual([]);
    expect(normalised(exportOf(dest.id))).toEqual(normalised(exported));
    const back = exportOf(dest.id);
    const newChild = back.tasks.find((t) => t.title === 'Child')!;
    expect(newChild.dueDate).toBe('2026-11-05');
    expect(newChild.parentRef).toBe(back.tasks.find((t) => t.title === 'Epic')!.ref);
    expect(newChild.key).toMatch(/-\d+$/);
    expect(newChild.key).not.toBe(exported.tasks.find((t) => t.title === 'Child')!.key);
    expect(back.relations).toContainEqual({ from: back.tasks.find((t) => t.title === 'Dup')!.ref, to: newChild.ref, kind: 'duplicates' });
  });

  it('drops unknown parent refs and relation edges with warnings; a bad due date is dropped', () => {
    const dest = target();
    const file = envelope(
      [
        { ref: 'a', title: 'A', status: 'todo', parentRef: 'ghost', dueDate: 'tomorrow' },
        { ref: 'b', title: 'B', status: 'todo', parentRef: 'a', dueDate: '2026-12-24' },
      ],
      {
        relations: [
          { from: 'a', to: 'b', kind: 'relates' },
          { from: 'b', to: 'a', kind: 'relates' },
          { from: 'a', to: 'ghost', kind: 'relates' },
          { from: 'a', to: 'b', kind: 'weird' },
        ],
      },
    );
    const dry = svc.projectImport.run(dest.id, req(file, true));
    expect(dry).toMatchObject({ ok: true, counts: { parentLinks: 1, relationEdges: 1 } });
    const messages = dry.warnings.map((w) => w.message);
    expect(messages).toContain('Unknown parent ref "ghost": dropped');
    expect(messages.some((m) => m.includes('Due date "tomorrow"'))).toBe(true);
    expect(messages.some((m) => m.includes('2 relations dropped'))).toBe(true);
    expect(messages.some((m) => m.includes('unknown kind "weird"'))).toBe(true);
    expect(messages.some((m) => m.startsWith('Ignored fields'))).toBe(false);
    expect(svc.tasks.list(dest.id)).toHaveLength(0);
    const real = svc.projectImport.run(dest.id, req(file, false));
    expect(real.created?.tasks).toBe(2);
    expect(exportOf(dest.id).tasks.find((t) => t.title === 'B')).toMatchObject({ dueDate: '2026-12-24' });
  });

  it('a parent cycle in the file is a conflict (nothing written) and an error on a dry run', () => {
    const dest = target();
    const file = envelope([
      { ref: 'a', title: 'A', status: 'todo', parentRef: 'b' },
      { ref: 'b', title: 'B', status: 'todo', parentRef: 'a' },
    ]);
    expect(svc.projectImport.run(dest.id, req(file, true)).ok).toBe(false);
    expect(() => svc.projectImport.run(dest.id, req(file, false))).toThrow(ConflictError);
    expect(svc.tasks.list(dest.id)).toHaveLength(0);
  });

  it('round-trips an export into another project (refs remapped, blockedBy intact)', () => {
    const { project } = seedSource();
    const exported = svc.projectExport.render(project.id, 'json', { documents: true });
    const dest = target();
    const result = svc.projectImport.run(dest.id, req(exported, false));
    expect(result).toMatchObject({ ok: true, dryRun: false, errorCount: 0 });
    expect(result.created).toMatchObject({ tasks: 4, subtasks: 2, labels: 2, milestones: 1 });
    expect(result.counts).toMatchObject({ rows: 4, tasks: 4, subtasks: 2, blockedByEdges: 3, labelsExisting: 0, milestonesNew: ['v1'] });
    expect(result.counts.labelsNew).toEqual([
      { name: 'bug', color: 'red' },
      { name: 'ui', color: 'teal' },
    ]);
    const before = normalised(exportOf(project.id));
    const after = normalised(exportOf(dest.id));
    expect(after).toEqual(before);
    // New ids, never the file's refs.
    const srcRefs = new Set(exportOf(project.id).tasks.map((t) => t.ref));
    expect(exportOf(dest.id).tasks.some((t) => srcRefs.has(t.ref))).toBe(false);
  });

  it('keeps note entry authors, imports tasks unassigned and records the originals in task.created', () => {
    const { project, agent } = seedSource();
    svc.tasks.claim((svc.tasks.list(project.id).find((t) => t.title === 'A open'))!.id, agent.id);
    const exported = exportOf(project.id);
    const dest = target();
    svc.projectImport.run(dest.id, req(JSON.stringify(exported), false, { fileName: 'board.json' }));
    const tasks = svc.tasks.list(dest.id);
    expect(tasks.every((t) => t.assignedAgentId === null)).toBe(true);
    const a = svc.tasks.mustGet(tasks.find((t) => t.title === 'A open')!.id);
    expect(a.noteEntries.find((e) => e.body === 'task entry')?.agentName).toBe('alice');
    const created = svc.activity.listForTask(a.id, 50).find((e) => e.type === 'task.created')!;
    const original = exported.tasks.find((t) => t.title === 'A open')!;
    expect(created.payload).toMatchObject({
      imported: { source: 'awm-json', originalCreatedAt: original.createdAt, assignee: 'alice' },
    });
    expect(a.createdAt).not.toBe(original.createdAt);
    const imported = svc.activity.listForProject(dest.id, 100).find((e) => e.type === 'project.imported')!;
    expect(imported.taskId).toBeNull();
    expect(imported.payload).toEqual({
      source: 'awm-json',
      fileName: 'board.json',
      tasks: 4,
      subtasks: 2,
      labelsCreated: 2,
      milestonesCreated: 1,
      skipped: 0,
      warnings: 0,
    });
  });

  it('dry run writes nothing, emits nothing and returns the real result', () => {
    const { project } = seedSource();
    const exported = svc.projectExport.render(project.id, 'json', { documents: true });
    const dest = target();
    const activityBefore = svc.activity.listForProject(dest.id, 200).length;
    events = [];
    const preview = svc.projectImport.run(dest.id, req(exported, true));
    expect(events).toEqual([]);
    expect(svc.tasks.list(dest.id)).toEqual([]);
    expect(svc.labels.list(dest.id)).toEqual([]);
    expect(svc.milestones.list(dest.id)).toEqual([]);
    expect(svc.activity.listForProject(dest.id, 200)).toHaveLength(activityBefore);
    expect(preview.created).toBeUndefined();
    const real = svc.projectImport.run(dest.id, req(exported, false));
    const { dryRun: _d1, ...previewRest } = preview;
    const { dryRun: _d2, created: _c, ...realRest } = real;
    expect(previewRest).toEqual(realRest);
  });

  it('emits one task.changed for the project', () => {
    const { project } = seedSource();
    const exported = svc.projectExport.render(project.id, 'json');
    const dest = target();
    events = [];
    svc.projectImport.run(dest.id, req(exported, false));
    expect(events.filter((e) => e.type === 'task.changed')).toEqual([{ type: 'task.changed', projectId: dest.id }]);
    expect(events.some((e) => e.type === 'label.changed')).toBe(true);
    expect(events.some((e) => e.type === 'milestone.changed')).toBe(true);
  });

  it('rolls everything back when a service rule fails mid-batch (cycle): 409 real, ok:false dry run', () => {
    const dest = target();
    const content = envelope(
      [
        { ref: 'a', title: 'A', status: 'todo', labels: ['fresh'], milestone: 'm1', blockedBy: ['b'] },
        { ref: 'b', title: 'B', status: 'todo', blockedBy: ['a'] },
      ],
      { labels: [{ name: 'fresh', color: 'pink' }] },
    );
    const preview = svc.projectImport.run(dest.id, req(content, true));
    expect(preview.ok).toBe(false);
    expect(preview.errors[0]?.message).toMatch(/cycle/i);
    expect(() => svc.projectImport.run(dest.id, req(content, false))).toThrow(ConflictError);
    expect(svc.tasks.list(dest.id)).toEqual([]);
    expect(svc.labels.list(dest.id)).toEqual([]);
    expect(svc.milestones.list(dest.id)).toEqual([]);
    expect(svc.activity.listForProject(dest.id, 200).filter((e) => e.type !== 'project.created')).toEqual([]);
  });

  it('409 on the project label cap; the dry run reports it', () => {
    const dest = target();
    for (let i = 0; i < 49; i++) svc.labels.create(dest.id, { name: `l${i}` });
    const content = envelope([{ ref: 'a', title: 'A', status: 'todo', labels: ['x', 'y'] }]);
    const preview = svc.projectImport.run(dest.id, req(content, true));
    expect(preview).toMatchObject({ ok: false, errors: [{ message: expect.stringMatching(/Too many labels/) }] });
    expect(() => svc.projectImport.run(dest.id, req(content, false))).toThrow(ConflictError);
    expect(svc.labels.list(dest.id)).toHaveLength(49);
  });

  it('bypasses the review gate for done tasks of an agent import; in_review becomes done without the gate', () => {
    const { agent } = svc.agents.register({ name: 'bot', project: 'target' });
    const dest = target();
    const content = envelope([
      { ref: 'a', title: 'Done one', status: 'done' },
      { ref: 'b', title: 'Review one', status: 'in_review' },
    ]);
    // No gate: in_review is imported as done with a warning.
    const plain = svc.projectImport.run(dest.id, req(content, true), { agentId: agent.id });
    expect(plain.counts.byStatus).toEqual({ done: 2 });
    expect(plain.warnings.map((w) => w.message)).toContain('1 task in_review imported as done (the project has no review gate)');
    svc.projects.update(dest.id, { reviewRequired: true });
    const gated = svc.projectImport.run(dest.id, req(content, false), { agentId: agent.id });
    expect(gated.ok).toBe(true);
    expect(svc.tasks.list(dest.id).map((t) => [t.title, t.status])).toEqual([
      ['Done one', 'done'],
      ['Review one', 'in_review'],
    ]);
  });

  it('an agent importing an in_progress task that is not ready gets the readiness 409', () => {
    const { agent } = svc.agents.register({ name: 'bot', project: 'target' });
    const dest = target();
    const content = envelope([
      { ref: 'a', title: 'First', status: 'todo' },
      { ref: 'b', title: 'Second', status: 'in_progress', blockedBy: ['a'] },
    ]);
    expect(svc.projectImport.run(dest.id, req(content, true), { agentId: agent.id }).ok).toBe(false);
    expect(() => svc.projectImport.run(dest.id, req(content, false), { agentId: agent.id })).toThrow(ConflictError);
    // The UI may.
    expect(svc.projectImport.run(dest.id, req(content, false)).ok).toBe(true);
  });

  it('reports unknown fields once and keeps going', () => {
    const dest = target();
    const content = envelope(
      [
        { ref: 'a', title: 'A', status: 'todo', parentRef: null, extraThing: [] },
        { ref: 'b', title: 'B', status: 'todo', parentRef: 'a', subtasks: [{ title: 's', due: 'x' }] },
      ],
      { futureThing: [] },
    );
    const result = svc.projectImport.run(dest.id, req(content, false));
    expect(result.ok).toBe(true);
    expect(result.warnings[0]?.message).toBe('Ignored fields: futureThing (1 task), extraThing (1 task), subtasks.due (1 task)');
  });

  it('round-trips custom field definitions and values (text, choice, multi_choice, boolean, archived)', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'source' });
    svc.fields.create(project.id, { name: 'Note', type: 'text', inList: true });
    svc.fields.create(project.id, { name: 'Severity', type: 'choice', options: [{ name: 'low', color: 'green' }, { name: 'high', color: 'red' }], filterable: true, required: true });
    svc.fields.create(project.id, { name: 'Areas', type: 'multi_choice', options: [{ name: 'ui' }, { name: 'api' }] });
    svc.fields.create(project.id, { name: 'Hot', type: 'boolean' });
    svc.fields.create(project.id, { name: 'Old', type: 'number', onCard: true });
    const a = svc.tasks.create({ projectId: project.id, title: 'A', fields: { Severity: 'high' } });
    svc.tasks.create({ projectId: project.id, title: 'B', fields: { Severity: 'low' } });
    svc.tasks.update(a.id, { fields: { Note: 'hello', Areas: ['api'], Hot: true, Old: 7 } });
    svc.fields.update(svc.fields.getByName(project.id, 'Old')!.id, { archived: true });
    const exported = exportOf(project.id);

    const dest = target();
    const dry = svc.projectImport.run(dest.id, req(JSON.stringify(exported), true));
    expect(dry).toMatchObject({ ok: true, counts: { fieldsNew: ['Note', 'Severity', 'Areas', 'Hot', 'Old'] } });
    expect(dry.warnings).toEqual([]);
    expect(svc.fields.allOf(dest.id)).toHaveLength(0);

    const real = svc.projectImport.run(dest.id, req(JSON.stringify(exported), false));
    expect(real.ok).toBe(true);
    expect(real.warnings).toEqual([]);
    const back = exportOf(dest.id);
    expect(back.customFields).toEqual(exported.customFields);
    expect(back.tasks.map((t) => [t.title, t.fields])).toEqual(exported.tasks.map((t) => [t.title, t.fields]));
    expect(exported.tasks.find((t) => t.title === 'A')!.fields).toEqual({ Note: 'hello', Severity: 'high', Areas: ['api'], Hot: true, Old: 7 });

    // Importing again: the definitions exist now; only values are written (the archived field drops them).
    const again = svc.projectImport.run(dest.id, req(JSON.stringify(exported), false));
    expect(again.counts.fieldsNew).toBeUndefined();
    expect(again.warnings.map((w) => w.message)).toEqual(['Custom field "Old" is archived in the project: values dropped']);
  });

  it('uses existing fields, drops bad values and unknown options with row warnings, and undefined fields once', () => {
    const dest = target();
    svc.fields.create(dest.id, { name: 'Severity', type: 'choice', options: [{ name: 'low' }, { name: 'high' }] });
    svc.fields.create(dest.id, { name: 'Size', type: 'number' });
    const file = envelope(
      [
        { ref: 'a', title: 'A', status: 'todo', fields: { severity: 'HIGH', Size: 'big', Ghost: 'x' } },
        { ref: 'b', title: 'B', status: 'todo', fields: { Severity: 'urgent', Size: 4, Ghost: 'y' } },
      ],
      { customFields: [{ name: 'Size', type: 'text' }] },
    );
    const result = svc.projectImport.run(dest.id, req(file, false));
    expect(result.ok).toBe(true);
    const messages = result.warnings.map((w) => w.message);
    expect(messages).toContain('Custom field "Size" is number in the project but text in the file: values dropped');
    expect(messages.filter((m) => m.includes('"Ghost"'))).toEqual(['Custom field "Ghost" is not defined in the project: values dropped']);
    expect(messages.some((m) => m.startsWith('Field Severity: unknown option "urgent"') && m.endsWith('dropped'))).toBe(true);
    const back = exportOf(dest.id);
    expect(back.tasks.find((t) => t.title === 'A')!.fields).toEqual({ Severity: 'high' });
    expect(back.tasks.find((t) => t.title === 'B')!.fields).toEqual({});
  });

  it('respects the 30-field cap: extra definitions are warned about and their values dropped', () => {
    const dest = target();
    for (let i = 0; i < 29; i++) svc.fields.create(dest.id, { name: `F${i}`, type: 'text' });
    const file = envelope([{ ref: 'a', title: 'A', status: 'todo', fields: { N1: 'x', N2: 'y' } }], {
      customFields: [
        { name: 'N1', type: 'text' },
        { name: 'N2', type: 'text' },
      ],
    });
    const result = svc.projectImport.run(dest.id, req(file, false));
    expect(result.counts.fieldsNew).toEqual(['N1']);
    expect(result.warnings.map((w) => w.message)).toEqual(['Too many custom fields in the project (max 30): "N2" not created, values dropped']);
    expect(svc.fields.allOf(dest.id)).toHaveLength(30);
    expect(exportOf(dest.id).tasks[0]!.fields).toMatchObject({ N1: 'x' });
  });

  it('a file without customFields imports as before (no field warnings, no fields)', () => {
    const dest = target();
    const result = svc.projectImport.run(dest.id, req(envelope([{ ref: 'a', title: 'A', status: 'todo' }]), false));
    expect(result.warnings).toEqual([]);
    expect(result.counts.fieldsNew).toBeUndefined();
    expect(Object.keys(exportOf(dest.id))).not.toContain('customFields');
  });

  it('refuses unreadable files with InvalidInputError', () => {
    const dest = target();
    expect(() => svc.projectImport.run(dest.id, req('{nope', true))).toThrow(/Not valid JSON/);
    expect(() => svc.projectImport.run(dest.id, req('{"tasks":[]}', true))).toThrow(/Not an AWM export/);
    expect(() => svc.projectImport.run(dest.id, req(envelope([], { version: EXPORT_VERSION + 1 }), true))).toThrow(
      `Export file is from a newer AWM (version ${EXPORT_VERSION + 1})`,
    );
    expect(() => svc.projectImport.run(dest.id, req(JSON.stringify({ format: 'awm-export', version: 1 }), true))).toThrow(InvalidInputError);
    expect(() => svc.projectImport.run('nope', req(envelope([]), true))).toThrow(NotFoundError);
  });

  it('row errors: bad task, unknown blocked_by ref, duplicate ref; real run is a 400 naming the first', () => {
    const dest = target();
    const content = envelope([
      { ref: 'a', title: 'A', status: 'later' },
      { ref: 'b', title: 'B', status: 'todo', blockedBy: ['zzz'] },
      { ref: 'b', title: 'B2', status: 'todo' },
    ]);
    const preview = svc.projectImport.run(dest.id, req(content, true));
    expect(preview.ok).toBe(false);
    expect(preview.errorCount).toBe(3);
    expect(preview.errors).toEqual([
      { row: 1, message: expect.stringMatching(/^Task 1: status/) },
      { row: 3, message: 'Duplicate ref "b"' },
      { row: 2, message: 'Unknown blocked_by ref "zzz"' },
    ]);
    expect(() => svc.projectImport.run(dest.id, req(content, false))).toThrow(/^Import has 3 errors \(first: row 1: Task 1: status/);
    expect(svc.tasks.list(dest.id)).toEqual([]);
  });

  it('applies the caps with warnings', () => {
    const dest = target();
    const labels = Array.from({ length: 12 }, (_, i) => `lab${i}`);
    const content = envelope([
      { ref: 'x0', title: 'x'.repeat(320), status: 'todo', description: 'd'.repeat(10_050), labels },
      ...Array.from({ length: 22 }, (_, i) => ({ ref: `d${i}`, title: `dep ${i}`, status: 'done' })),
      {
        ref: 'big',
        title: 'Big',
        status: 'todo',
        blockedBy: Array.from({ length: 22 }, (_, i) => `d${i}`),
        subtasks: Array.from({ length: 105 }, (_, i) => ({ title: `s${i}` })),
      },
      { ref: 'self', title: 'Self', status: 'todo', blockedBy: ['self'] },
      { ref: 'empty', title: '   ', status: 'todo' },
    ]);
    const result = svc.projectImport.run(dest.id, req(content, false));
    expect(result.ok).toBe(true);
    const messages = result.warnings.map((w) => `${w.row ?? '-'} ${w.message}`);
    expect(messages).toEqual(
      expect.arrayContaining([
        '26 Empty title, task skipped',
        '1 Title cut to 300 characters',
        '1 Description cut to 10000 characters',
        '1 More than 10 labels: only the first 10 kept',
        '24 More than 100 subtasks: only the first 100 kept',
        '24 Blocked by more than 20 tasks: only the first 20 kept',
        '25 A task cannot depend on itself: dropped',
      ]),
    );
    expect(result.counts).toMatchObject({ rows: 26, tasks: 25, skipped: 1, blockedByEdges: 20, subtasks: 100 });
    const big = svc.tasks.list(dest.id).find((t) => t.title === 'Big')!;
    expect(big.blockedBy).toHaveLength(20);
    expect(svc.tasks.list(dest.id).find((t) => t.title.startsWith('xxx'))!.title).toHaveLength(300);
  });

  it(`refuses more than ${IMPORT_MAX_TASKS} tasks and imports more than the bulk cap of 200`, () => {
    const dest = target();
    const many = (n: number) => envelope(Array.from({ length: n }, (_, i) => ({ ref: `r${i}`, title: `T${i}`, status: 'todo' })));
    expect(() => svc.projectImport.run(dest.id, req(many(IMPORT_MAX_TASKS + 1), true))).toThrow(`Too many rows (max ${IMPORT_MAX_TASKS})`);
    const result = svc.projectImport.run(dest.id, req(many(250), false));
    expect(result.created?.tasks).toBe(250);
    expect(result.created?.taskIds).toHaveLength(200);
    expect(result.sample).toHaveLength(20);
  });

  it('counts duplicate titles and skips them on request (with their blocked_by edges)', () => {
    const dest = target();
    svc.tasks.create({ projectId: dest.id, title: 'Existing' });
    const content = envelope([
      { ref: 'a', title: 'existing ', status: 'todo' },
      { ref: 'b', title: 'New', status: 'todo', blockedBy: ['a'] },
    ]);
    const plain = svc.projectImport.run(dest.id, req(content, true));
    expect(plain.counts).toMatchObject({ duplicateTitles: 1, tasks: 2, skipped: 0, blockedByEdges: 1 });
    const skip = svc.projectImport.run(dest.id, req(content, false, { skipDuplicateTitles: true }));
    expect(skip.counts).toMatchObject({ duplicateTitles: 1, tasks: 1, skipped: 1, blockedByEdges: 0 });
    expect(skip.warnings.map((w) => w.message)).toContain('Blocked by "a", which is skipped: dropped');
    expect(svc.tasks.list(dest.id).map((t) => t.title)).toEqual(['Existing', 'New']);
  });

  it('uses existing labels and milestones; createLabels / createMilestones false drop unknown names', () => {
    const dest = target();
    svc.labels.create(dest.id, { name: 'Bug', color: 'blue' });
    svc.milestones.create(dest.id, { name: 'V1' });
    const content = envelope([{ ref: 'a', title: 'A', status: 'todo', labels: ['bug', 'other'], milestone: 'v1' }, { ref: 'b', title: 'B', status: 'todo', milestone: 'v2' }]);
    const preview = svc.projectImport.run(dest.id, req(content, true));
    expect(preview.counts).toMatchObject({ labelsExisting: 1, labelsNew: [{ name: 'other', color: 'gray' }], milestonesExisting: 1, milestonesNew: ['v2'] });
    const off = svc.projectImport.run(dest.id, req(content, false, { createLabels: false, createMilestones: false }));
    expect(off.created).toMatchObject({ labels: 0, milestones: 0 });
    expect(off.warnings.map((w) => w.message)).toEqual([
      'Label "other" does not exist in the project: dropped (creating labels is off)',
      'Milestone "v2" does not exist in the project: dropped (creating milestones is off)',
    ]);
    const a = svc.tasks.list(dest.id).find((t) => t.title === 'A')!;
    expect(a.labels.map((l) => l.name)).toEqual(['Bug']);
  });

  it('rejects files the csv and trello parsers cannot read', () => {
    const dest = target();
    expect(() => svc.projectImport.run(dest.id, { source: 'csv', content: '', dryRun: true })).toThrow(InvalidInputError);
    expect(() => svc.projectImport.run(dest.id, { source: 'trello', content: '{}', dryRun: true })).toThrow(InvalidInputError);
  });

  it('round-trips sprints (planned / active / completed) and the tasks in them; dry run equals the real run', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'source' });
    const old = svc.sprints.create(project.id, { name: 'Sprint 1', goal: 'Old goal', startDate: '2026-01-01', endDate: '2026-01-14' });
    const now = svc.sprints.create(project.id, { name: 'Sprint 2', startDate: '2026-02-01', endDate: '2026-02-14' });
    svc.sprints.create(project.id, { name: 'Sprint 3', goal: 'Plan', startDate: '2026-03-01', endDate: '2026-03-14' });
    svc.tasks.create({ projectId: project.id, title: 'A', sprintId: old.id });
    svc.tasks.create({ projectId: project.id, title: 'B', sprint: 'Sprint 3' });
    svc.tasks.create({ projectId: project.id, title: 'C backlog' });
    svc.sprints.start(old.id);
    svc.sprints.complete(old.id, { openTasks: 'keep' });
    svc.sprints.start(now.id);
    svc.tasks.update(svc.tasks.create({ projectId: project.id, title: 'D' }).id, { sprintId: now.id });
    const exported = exportOf(project.id);

    const dest = target();
    const dry = svc.projectImport.run(dest.id, req(JSON.stringify(exported), true));
    expect(dry).toMatchObject({ ok: true, counts: { sprintsNew: ['Sprint 1', 'Sprint 2', 'Sprint 3'] } });
    expect(dry.warnings.map((w) => w.message)).toEqual(['Sprints "Sprint 1", "Sprint 2" were active or completed in the file: created as planned']);
    expect(svc.sprints.list(dest.id)).toHaveLength(0);

    const real = svc.projectImport.run(dest.id, req(JSON.stringify(exported), false));
    expect(real.ok).toBe(true);
    expect(real.warnings).toEqual(dry.warnings);
    expect(real.counts).toEqual(dry.counts);
    const back = exportOf(dest.id);
    expect(back.sprints).toEqual(exported.sprints!.map((x) => ({ ...x, state: 'planned' })));
    expect(back.tasks.map((t) => [t.title, t.sprint])).toEqual(exported.tasks.map((t) => [t.title, t.sprint]));
    expect(exported.tasks.map((t) => [t.title, t.sprint])).toEqual([['A', 'Sprint 1'], ['B', 'Sprint 3'], ['C backlog', null], ['D', 'Sprint 2']]);

    // Again: the sprints exist now (planned): nothing new, no warning, tasks planned into them.
    const again = svc.projectImport.run(dest.id, req(JSON.stringify(exported), false));
    expect(again.counts.sprintsNew).toBeUndefined();
    expect(again.warnings).toEqual([]);
  });

  it('leaves a task whose sprint is completed in the project in the backlog, with one counted warning', () => {
    const dest = target();
    const done = svc.sprints.create(dest.id, { name: 'Sprint 1', startDate: '2026-01-01', endDate: '2026-01-14' });
    svc.sprints.start(done.id);
    svc.sprints.complete(done.id, { openTasks: 'backlog' });
    svc.sprints.create(dest.id, { name: 'Next', startDate: '2026-05-01', endDate: '2026-05-14' });
    const file = envelope(
      [
        { ref: 'a', title: 'A', status: 'todo', sprint: 'sprint 1' },
        { ref: 'b', title: 'B', status: 'todo', sprint: 'SPRINT 1' },
        { ref: 'c', title: 'C', status: 'todo', sprint: 'next' },
      ],
      { sprints: [{ name: 'Sprint 1', goal: null, startDate: '2026-01-01', endDate: '2026-01-14', state: 'completed' }] },
    );
    const result = svc.projectImport.run(dest.id, req(file, false));
    expect(result.ok).toBe(true);
    expect(result.warnings.map((w) => w.message)).toEqual(['2 tasks in the completed sprint "Sprint 1" (read-only) imported into the backlog']);
    expect(result.counts.sprintsNew).toBeUndefined();
    expect(exportOf(dest.id).tasks.map((t) => [t.title, t.sprint])).toEqual([['A', null], ['B', null], ['C', 'Next']]);
  });

  it('drops an invalid sprint name with a row warning and keeps the task in the backlog', () => {
    const dest = target();
    const file = envelope([
      { ref: 'a', title: 'A', status: 'todo', sprint: 'Active' },
      { ref: 'b', title: 'B', status: 'todo', sprint: 'x'.repeat(81) },
    ]);
    const result = svc.projectImport.run(dest.id, req(file, false));
    expect(result.ok).toBe(true);
    expect(result.warnings.filter((w) => w.row !== undefined).map((w) => w.row)).toEqual([1, 2]);
    expect(svc.sprints.list(dest.id)).toHaveLength(0);
    expect(svc.tasks.list(dest.id).every((t) => t.sprintId === null)).toBe(true);
  });

  it('a file without sprints imports as before (no sprint warnings, no sprints)', () => {
    const dest = target();
    const result = svc.projectImport.run(dest.id, req(envelope([{ ref: 'a', title: 'A', status: 'todo' }]), false));
    expect(result.warnings).toEqual([]);
    expect(result.counts.sprintsNew).toBeUndefined();
    expect(Object.keys(exportOf(dest.id))).not.toContain('sprints');
  });

  describe('acceptance criteria', () => {
    const critsOf = (projectId: string, title: string) => exportOf(projectId).tasks.find((t) => t.title === title)!.criteria;

    it('round-trips texts, order and tick state; dry run writes none', () => {
      const { project, a } = seedSource();
      const cs = svc.criteria.add(a.id, { texts: ['first', 'has ; semi', '=third'] });
      svc.criteria.update(cs[0]!.id, { done: true });
      svc.criteria.update(cs[2]!.id, { done: true });
      const exported = svc.projectExport.render(project.id, 'json');
      const dest = target();
      svc.projectImport.run(dest.id, req(exported, true));
      expect(svc.tasks.list(dest.id)).toEqual([]);
      svc.projectImport.run(dest.id, req(exported, false));
      expect(critsOf(dest.id, 'A open')).toEqual([
        { text: 'first', done: true },
        { text: 'has ; semi', done: false },
        { text: '=third', done: true },
      ]);
      expect(critsOf(dest.id, 'B done')).toEqual([]);
      const created = svc.activity.listForProject(dest.id, 200).find((e) => e.type === 'task.created' && (e.payload as { title?: string }).title === 'A open');
      expect((created!.payload as { criteriaCount?: number }).criteriaCount).toBe(3);
      expect(svc.activity.listForProject(dest.id, 200).some((e) => e.type === 'criterion.added')).toBe(false);
    });

    it('warns about empty, over-long and over-cap criteria and keeps the rest', () => {
      const dest = target();
      const many = Array.from({ length: 52 }, (_, i) => ({ text: `c${i}`, done: i === 0 }));
      const result = svc.projectImport.run(
        dest.id,
        req(envelope([{ ref: 'a', title: 'A', status: 'todo', criteria: [{ text: '  ' }, { text: 'x'.repeat(600), done: true }, ...many] }]), false),
      );
      expect(result.ok).toBe(true);
      expect(result.warnings.map((w) => w.message)).toEqual([
        '1 empty criterion dropped',
        'criteria text cut to 500 characters'.replace('criteria text', '1 criterion text'),
        'More than 50 criteria: only the first 50 kept',
      ]);
      const crits = critsOf(dest.id, 'A')!;
      expect(crits).toHaveLength(50);
      expect(crits[0]).toEqual({ text: 'x'.repeat(500), done: true });
    });

    it('a file without criteria imports with none and no warnings', () => {
      const dest = target();
      const result = svc.projectImport.run(dest.id, req(envelope([{ ref: 'a', title: 'A', status: 'todo' }]), false));
      expect(result.warnings).toEqual([]);
      expect(critsOf(dest.id, 'A')).toEqual([]);
    });
  });
});

describe('project import: migration options', () => {
  it('preserveTimestamps keeps createdAt and records the completion at completedAt (status replay, export)', () => {
    const { project } = seedSource();
    const exported = exportOf(project.id);
    const dest = target();
    const result = svc.projectImport.run(dest.id, req(JSON.stringify(exported), false, { preserveTimestamps: true }));
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    const byTitle = new Map(svc.tasks.list(dest.id, { includeDone: true }).map((t) => [t.title, t]));
    const srcA = exported.tasks.find((t) => t.title === 'A open')!;
    const srcB = exported.tasks.find((t) => t.title === 'B done')!;
    const a = svc.tasks.mustGet(byTitle.get('A open')!.id);
    const b = svc.tasks.mustGet(byTitle.get('B done')!.id);
    expect(a.createdAt).toBe(srcA.createdAt);
    expect(a.updatedAt).toBe(srcA.createdAt);
    expect(a.subtasks.every((s) => s.createdAt === srcA.createdAt)).toBe(true);
    expect(b.createdAt).toBe(srcB.createdAt);
    // B's blockedBy edge is written after the insert and bumps updatedAt (only the creation / completion are kept).
    expect(b.updatedAt >= srcB.completedAt!).toBe(true);
    // History: created as todo at createdAt, done at completedAt (the replay sees the real completion).
    const rowsA = svc.activity.listForTask(a.id, 50);
    const createdA = rowsA.find((e) => e.type === 'task.created')!;
    expect(createdA.createdAt).toBe(srcA.createdAt);
    expect(createdA.payload).toMatchObject({ status: srcA.status, imported: { originalCreatedAt: srcA.createdAt } });
    expect(rowsA.some((e) => e.type === 'task.status_changed')).toBe(false);
    const rowsB = svc.activity.listForTask(b.id, 50);
    expect(rowsB.find((e) => e.type === 'task.created')).toMatchObject({ createdAt: srcB.createdAt, payload: { status: 'todo' } });
    expect(rowsB.find((e) => e.type === 'task.status_changed')).toMatchObject({
      createdAt: srcB.completedAt,
      payload: { from: 'todo', to: 'done', imported: true },
    });
    const reExported = exportOf(dest.id);
    expect(reExported.tasks.find((t) => t.title === 'B done')).toMatchObject({ createdAt: srcB.createdAt, completedAt: srcB.completedAt });
    expect(reExported.tasks.find((t) => t.title === 'A open')).toMatchObject({ createdAt: srcA.createdAt, completedAt: null });
    // The archived done task keeps its completion too.
    const srcC = exported.tasks.find((t) => t.title === 'C archived')!;
    expect(reExported.tasks.find((t) => t.title === 'C archived')).toMatchObject({ completedAt: srcC.completedAt, archived: true });
  });

  it('preserveTimestamps drops invalid or inconsistent times with a row warning; off by default', () => {
    const dest = target();
    const content = envelope([
      { ref: 'a', title: 'bad created', status: 'todo', createdAt: 'yesterday' },
      { ref: 'b', title: 'bad completed', status: 'done', createdAt: '2026-01-02T00:00:00.000Z', completedAt: 'soon' },
      { ref: 'c', title: 'completed before created', status: 'done', createdAt: '2026-01-02T00:00:00.000Z', completedAt: '2026-01-01T00:00:00.000Z' },
      { ref: 'd', title: 'completed without created', status: 'done', completedAt: '2026-01-01T00:00:00.000Z' },
      { ref: 'e', title: 'open with completed', status: 'todo', createdAt: '2026-01-02T00:00:00+02:00', completedAt: '2026-01-03T00:00:00.000Z' },
    ]);
    const preview = svc.projectImport.run(dest.id, req(content, true, { preserveTimestamps: true }));
    expect(preview.ok).toBe(true);
    expect(preview.warnings.map((w) => `${w.row}: ${w.message}`)).toEqual([
      '1: created_at "yesterday" is not a date: import time used',
      '2: completed_at "soon" is not a date: import time used',
      '3: completed_at "2026-01-01T00:00:00.000Z" is before created_at: import time used',
      '4: completed_at without a created_at: import time used',
    ]);
    svc.projectImport.run(dest.id, req(content, false, { preserveTimestamps: true }));
    const byTitle = new Map(svc.tasks.list(dest.id, { includeDone: true }).map((t) => [t.title, t]));
    const nowish = Date.now();
    expect(Math.abs(Date.parse(byTitle.get('bad created')!.createdAt) - nowish)).toBeLessThan(60_000);
    // Offsets are normalised to UTC ISO; an open task's completedAt is ignored (no status row).
    const e = byTitle.get('open with completed')!;
    expect(e.createdAt).toBe('2026-01-01T22:00:00.000Z');
    expect(svc.activity.listForTask(e.id, 50).some((r) => r.type === 'task.status_changed')).toBe(false);
    const b = byTitle.get('bad completed')!;
    expect(b.createdAt).toBe('2026-01-02T00:00:00.000Z');
    expect(svc.activity.listForTask(b.id, 50).find((r) => r.type === 'task.created')!.payload).toMatchObject({ status: 'done' });
    // Default: the import time, as before.
    const other = svc.projects.getOrCreateByName('other');
    svc.projectImport.run(other.id, req(envelope([{ ref: 'x', title: 'X', status: 'todo', createdAt: '2026-01-02T00:00:00.000Z' }]), false));
    expect(svc.tasks.list(other.id)[0]!.createdAt).not.toBe('2026-01-02T00:00:00.000Z');
  });

  it('mapAssignees assigns open tasks to the project agent with the same name; done tasks and unknown names stay unassigned', () => {
    const { project, agent } = seedSource();
    const tasks = svc.tasks.list(project.id, { includeDone: true });
    svc.tasks.claim(tasks.find((t) => t.title === 'A open')!.id, agent.id);
    const exported = exportOf(project.id);
    // The done task carries an assignee too (informational), the blocked one an unknown name.
    exported.tasks.find((t) => t.title === 'B done')!.assignee = 'alice';
    exported.tasks.find((t) => t.title === 'D blocked')!.assignee = 'Bob';
    const { agent: targetAlice, project: dest } = svc.agents.register({ name: 'Alice', project: 'target' });
    const preview = svc.projectImport.run(dest.id, req(JSON.stringify(exported), true, { mapAssignees: true }));
    expect(preview.counts.assigneesMapped).toBe(1);
    expect(preview.warnings).toEqual([{ message: '1 assignee not found in the project: "Bob" (tasks imported unassigned)' }]);
    const result = svc.projectImport.run(dest.id, req(JSON.stringify(exported), false, { mapAssignees: true }));
    expect(result.counts.assigneesMapped).toBe(1);
    const byTitle = new Map(svc.tasks.list(dest.id, { includeDone: true }).map((t) => [t.title, t]));
    expect(byTitle.get('A open')!.assignedAgentId).toBe(targetAlice.id);
    expect(byTitle.get('B done')!.assignedAgentId).toBeNull();
    expect(byTitle.get('D blocked')!.assignedAgentId).toBeNull();
    // Off by default: nothing assigned, no warning, no count.
    const other = svc.projects.getOrCreateByName('other');
    const plain = svc.projectImport.run(other.id, req(JSON.stringify(exported), false));
    expect(plain.counts.assigneesMapped).toBeUndefined();
    expect(svc.tasks.list(other.id).every((t) => t.assignedAgentId === null)).toBe(true);
  });
});

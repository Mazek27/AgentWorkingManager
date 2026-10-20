import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { InvalidInputError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { parseTrello } from './project-import/trello.js';

const board = readFileSync(new URL('./__fixtures__/import/trello-board.json', import.meta.url), 'utf8');

describe('parseTrello', () => {
  it('rejects non-JSON and files without cards', () => {
    expect(() => parseTrello('nope', {})).toThrow(InvalidInputError);
    expect(() => parseTrello('{"lists":[]}', {})).toThrow(InvalidInputError);
    expect(() => parseTrello('[]', {})).toThrow(InvalidInputError);
  });

  it('orders by list then pos, maps lists to statuses and skips closed cards and lists', () => {
    const d = parseTrello(board, {});
    expect(d.tasks.map((t) => [t.title, t.status])).toEqual([
      ['First todo', 'todo'],
      ['Second todo', 'todo'],
      ['Working on it', 'in_progress'],
      ['Shipped', 'done'],
      ['Odd list card', 'todo'],
    ]);
    expect(d.rows).toBe(7);
    expect(d.skipped).toBe(2);
    expect(d.warnings.filter((w) => w.message.startsWith('Closed'))).toHaveLength(2);
    expect(d.statusValues).toEqual([
      { value: 'To Do', count: 2, mapsTo: 'todo' },
      { value: 'Doing', count: 1, mapsTo: 'in_progress' },
      { value: 'Done', count: 1, mapsTo: 'done' },
      { value: 'Sprint Ideas', count: 1, mapsTo: null },
    ]);
  });

  it('applies listStatus and includeClosed (archived)', () => {
    const d = parseTrello(board, { listStatus: { 'sprint ideas': 'blocked' }, includeClosed: true });
    expect(d.tasks.find((t) => t.title === 'Odd list card')!.status).toBe('blocked');
    expect(d.skipped).toBe(0);
    expect(d.tasks.find((t) => t.title === 'Archived card')).toMatchObject({ status: 'done', archived: true });
    expect(d.tasks.find((t) => t.title === 'In closed list')!.archived).toBe(true);
    expect(d.tasks.find((t) => t.title === 'Shipped')!.archived).toBe(false);
  });

  it('maps labels (name, else colour; colours renamed), due dates, checklists and refs', () => {
    const d = parseTrello(board, {});
    const first = d.tasks[0]!;
    expect(first.labels).toEqual(['Bug', 'sky']);
    expect(d.tasks[1]!.labels).toEqual(['purple']);
    expect(d.labels).toEqual([
      { name: 'Bug', color: 'red' },
      { name: 'sky', color: 'cyan' },
      { name: 'purple', color: 'violet' },
    ]);
    expect(first.dueDate).toBe('2026-03-01');
    expect(d.tasks[1]!.dueDate).toBeNull();
    expect(d.warnings.some((w) => w.row === 1 && w.message.includes('Invalid due date'))).toBe(true);
    expect(first.description).toBe('Write the thing');
    expect(first.subtasks.map((s) => [s.title, s.status])).toEqual([
      ['Steps: Draft', 'done'],
      ['Steps: Review', 'todo'],
      ['Release: Tag', 'todo'],
    ]);
    expect(first.ref).toBe('5f0000000000000000000011');
    expect(first.original.externalRef).toBe('https://trello.com/c/aaa');
    expect(first.original.createdAt).toMatch(/^20\d\d-/);
    expect(d.ignoredFields).toEqual({ members: 1 });
  });

  describe('checklists option', () => {
    const cardWith = (checklists: unknown[]) =>
      JSON.stringify({
        cards: [{ id: 'a', name: 'X', idList: 'l', idChecklists: checklists.map((_, i) => `c${i}`) }],
        lists: [{ id: 'l', name: 'Backlog' }],
        checklists: checklists.map((c, i) => ({ id: `c${i}`, idCard: 'a', ...(c as object) })),
      });
    const two = cardWith([
      {
        name: 'Acceptance criteria',
        checkItems: [
          { name: ' b ', state: 'incomplete', pos: 2 },
          { name: 'a', state: 'complete', pos: 1 },
        ],
      },
      { name: 'Steps', checkItems: [{ name: 'one', state: 'complete' }] },
    ]);

    it('auto (default): by name, criteria in pos order with done state, no prefix for the lone subtask list', () => {
      for (const opts of [{}, { checklists: 'auto' as const }]) {
        const d = parseTrello(two, opts);
        expect(d.tasks[0]!.criteria).toEqual([
          { text: 'a', done: true },
          { text: 'b', done: false },
        ]);
        expect(d.tasks[0]!.subtasks.map((s) => [s.title, s.status])).toEqual([['one', 'done']]);
        expect(d.warnings.filter((w) => w.message.includes('acceptance criteria'))).toHaveLength(0);
      }
    });

    it('auto name rule', () => {
      const names = ['Acceptance', 'Criteria', 'Definition of Done', 'DoD', 'AC', 'Todo', 'Academy', 'Packaging'];
      const d = parseTrello(
        cardWith(names.map((name) => ({ name, checkItems: [{ name: 'i', state: 'incomplete' }] }))),
        {},
      );
      expect(d.tasks[0]!.criteria).toHaveLength(5);
      expect(d.tasks[0]!.subtasks.map((s) => s.title)).toEqual(['Todo: i', 'Academy: i', 'Packaging: i']);
    });

    it('subtasks: everything becomes subtasks with the prefix', () => {
      const d = parseTrello(two, { checklists: 'subtasks' });
      expect(d.tasks[0]!.criteria).toEqual([]);
      expect(d.tasks[0]!.subtasks.map((s) => s.title)).toEqual([
        'Acceptance criteria: a',
        'Acceptance criteria: b',
        'Steps: one',
      ]);
    });

    it('criteria: everything becomes criteria without a prefix', () => {
      const d = parseTrello(two, { checklists: 'criteria' });
      expect(d.tasks[0]!.subtasks).toEqual([]);
      expect(d.tasks[0]!.criteria).toEqual([
        { text: 'a', done: true },
        { text: 'b', done: false },
        { text: 'one', done: true },
      ]);
    });
  });
});

describe('trello through the import service', () => {
  let svc: Services;
  let sqlite: ReturnType<typeof openDb>['sqlite'];
  beforeEach(() => {
    const opened = openDb(':memory:');
    sqlite = opened.sqlite;
    svc = createServices(opened.db, new EventBus());
  });
  afterEach(() => sqlite.close());

  it('previews without writing and then writes the same result', () => {
    const project = svc.projects.getOrCreateByName('trello');
    const request = { source: 'trello' as const, content: board, options: { fileName: 'b.json' } };
    const dry = svc.projectImport.run(project.id, { ...request, dryRun: true });
    expect(dry).toMatchObject({ ok: true, dryRun: true, source: 'trello' });
    expect(dry.counts).toMatchObject({ tasks: 5, subtasks: 3 });
    expect(dry.statusValues).toHaveLength(4);
    expect(svc.tasks.list(project.id)).toEqual([]);

    const real = svc.projectImport.run(project.id, { ...request, dryRun: false });
    expect(real.ok).toBe(true);
    expect(real.counts.byStatus).toEqual(dry.counts.byStatus);
    const tasks = svc.tasks.list(project.id);
    expect(tasks.map((t) => t.title).sort()).toEqual([
      'First todo',
      'Odd list card',
      'Second todo',
      'Shipped',
      'Working on it',
    ]);
    expect(tasks.find((t) => t.title === 'First todo')!.dueDate).toBe('2026-03-01');
  });
  it('creates acceptance criteria on the task', () => {
    const project = svc.projects.getOrCreateByName('trello-ac');
    const content = JSON.stringify({
      cards: [{ id: 'a', name: 'X', idList: 'l', idChecklists: ['c'] }],
      lists: [{ id: 'l', name: 'Backlog' }],
      checklists: [
        {
          id: 'c',
          idCard: 'a',
          name: 'Acceptance',
          checkItems: [
            { name: 'works', state: 'complete' },
            { name: 'tested', state: 'incomplete' },
          ],
        },
      ],
    });
    svc.projectImport.run(project.id, { source: 'trello', content, options: {}, dryRun: false });
    const task = svc.tasks.list(project.id)[0]!;
    const full = svc.tasks.get(task.id);
    expect(full.criteria.map((c) => [c.text, c.done])).toEqual([
      ['works', true],
      ['tested', false],
    ]);
    expect(full.subtasks).toEqual([]);
  });
});

import { DEFAULT_PRIORITY, type TaskTemplate } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { templateDefaults, templatePrefill } from './templatePrefill';

const ts = '2026-10-08T00:00:00.000Z';
const tpl = (over: Partial<TaskTemplate> = {}): TaskTemplate => ({
  id: 'tp',
  projectId: 'p1',
  name: 'A',
  description: null,
  subtasks: ['s'],
  params: [],
  verification: [],
  steps: [{ title: 's', estimate: null, model: null }],
  labels: [],
  taskDescription: 'Desc A',
  criteria: [],
  priority: 'p1',
  estimate: 'M',
  createdAt: ts,
  updatedAt: ts,
  ...over,
});
const A = tpl();
const B = tpl({ id: 'tb', name: 'B', taskDescription: 'Desc B', priority: 'p3', estimate: 'XL' });
const blank = { description: '', priority: DEFAULT_PRIORITY, estimate: null };

describe('templateDefaults', () => {
  it('returns the form defaults for no template', () => {
    expect(templateDefaults(null)).toEqual(blank);
  });
  it('returns the form defaults for null fields', () => {
    expect(templateDefaults(tpl({ taskDescription: null, priority: null, estimate: null }))).toEqual(blank);
  });
  it('returns the template values', () => {
    expect(templateDefaults(A)).toEqual({ description: 'Desc A', priority: 'p1', estimate: 'M' });
  });
});

describe('templatePrefill', () => {
  it('None -> template fills all three', () => {
    expect(templatePrefill(null, A, blank)).toEqual({ description: 'Desc A', priority: 'p1', estimate: 'M' });
  });
  it('switching A -> B replaces untouched fields', () => {
    expect(templatePrefill(A, B, templateDefaults(A))).toEqual({
      description: 'Desc B',
      priority: 'p3',
      estimate: 'XL',
    });
  });
  it('keeps user-edited fields on switch', () => {
    const edited = { description: 'mine', priority: 'p0' as const, estimate: 30 };
    expect(templatePrefill(A, B, edited)).toEqual(edited);
  });
  it('replaces only the untouched fields', () => {
    expect(templatePrefill(A, B, { description: 'mine', priority: 'p1', estimate: 'M' })).toEqual({
      description: 'mine',
      priority: 'p3',
      estimate: 'XL',
    });
  });
  it('template -> None resets untouched fields to defaults', () => {
    expect(templatePrefill(A, null, templateDefaults(A))).toEqual(blank);
  });
  it('template -> None keeps edited fields', () => {
    expect(templatePrefill(A, null, { description: 'mine', priority: 'p1', estimate: 'M' })).toEqual({
      description: 'mine',
      priority: DEFAULT_PRIORITY,
      estimate: null,
    });
  });
  it('a template with null priority does not clobber an edited priority', () => {
    const noPrio = tpl({ priority: null });
    expect(templatePrefill(null, noPrio, { description: '', priority: 'p0', estimate: null }).priority).toBe('p0');
    expect(templatePrefill(null, noPrio, blank).priority).toBe(DEFAULT_PRIORITY);
  });
});

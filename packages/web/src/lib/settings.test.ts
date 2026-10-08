import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { exportCountsText, fieldErrorsOf, generalDraftOf, generalPatch, generalProblem } from './settings';

const project = {
  name: 'AgentWorkingManager',
  rootPath: 'C:\\code\\AgentWorkingManager',
  repoUrl: 'https://github.com/owner/AgentWorkingManager',
  description: null,
};

describe('General form', () => {
  it('draft mirrors the project with nulls as empty strings', () => {
    expect(generalDraftOf(project)).toEqual({
      name: 'AgentWorkingManager',
      rootPath: 'C:\\code\\AgentWorkingManager',
      repoUrl: 'https://github.com/owner/AgentWorkingManager',
      description: '',
    });
    expect(generalDraftOf({ name: 'x', rootPath: null, repoUrl: null, description: 'd' })).toEqual({ name: 'x', rootPath: '', repoUrl: '', description: 'd' });
  });

  it('generalPatch sends only changed fields, trimmed, emptied optionals as null; null when clean', () => {
    const draft = generalDraftOf(project);
    expect(generalPatch(project, draft)).toBeNull();
    expect(generalPatch(project, { ...draft, name: '  AgentWorkingManager ' })).toBeNull();
    expect(generalPatch(project, { ...draft, description: '  ' })).toBeNull();
    expect(generalPatch(project, { ...draft, name: 'AWM ' })).toEqual({ name: 'AWM' });
    expect(generalPatch(project, { ...draft, repoUrl: '', rootPath: '' })).toEqual({ repoUrl: null, rootPath: null });
    expect(generalPatch(project, { ...draft, description: 'Local task board.' })).toEqual({ description: 'Local task board.' });
  });

  it('generalProblem: only the name is required', () => {
    expect(generalProblem(generalDraftOf(project))).toBeNull();
    expect(generalProblem({ ...generalDraftOf(project), name: '  ' })).toBe('Name is required.');
    expect(generalProblem({ name: 'x', rootPath: '', repoUrl: '', description: '' })).toBeNull();
  });

  it('fieldErrorsOf maps zod issues to fields and keeps the rest as a form message', () => {
    expect(fieldErrorsOf(null)).toEqual({});
    expect(fieldErrorsOf(new Error('boom'))).toEqual({ form: 'boom' });
    expect(fieldErrorsOf(new ApiError(404, 'Project not found'))).toEqual({ form: 'Project not found' });
    const bad = new ApiError(400, 'Validation failed', [
      { code: 'invalid_format', path: ['repoUrl'], message: 'Invalid URL' },
      { code: 'too_big', path: ['name'], message: 'Too long' },
      { code: 'custom', path: [], message: 'Request body must be valid JSON' },
    ]);
    expect(fieldErrorsOf(bad)).toEqual({
      repoUrl: 'Invalid URL. Expected an http(s) URL such as https://github.com/owner/repo.',
      name: 'Too long',
      form: 'Request body must be valid JSON',
    });
    expect(fieldErrorsOf(new ApiError(400, 'Validation failed', []))).toEqual({ form: 'Validation failed' });
    expect(fieldErrorsOf(new ApiError(400, 'Validation failed', [{ path: ['definitionOfDone'], message: 'dup' }]))).toEqual({ form: 'dup' });
  });
});

describe('exportCountsText', () => {
  it('pluralises the archived and trashed counts', () => {
    expect(exportCountsText(14, { tasks: 2, subtasks: 0 })).toBe('14 archived tasks · 2 tasks in the trash');
    expect(exportCountsText(1, { tasks: 1, subtasks: 0 })).toBe('1 archived task · 1 task in the trash');
    expect(exportCountsText(0, { tasks: 0, subtasks: 0 })).toBe('0 archived tasks · 0 tasks in the trash');
    expect(exportCountsText(0, { tasks: 2, subtasks: 1 })).toBe('0 archived tasks · 2 tasks and 1 subtask in the trash');
  });
});

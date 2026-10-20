import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
import {
  errorLines,
  errorMessage,
  isApiError,
  isConflict,
  isUnavailable,
  QUESTION_CONFLICT_TEXT,
  zodIssues,
} from './errors';

const zod400 = new ApiError(400, 'Invalid body', [
  { path: ['url'], message: 'Invalid URL' },
  { path: ['events', 0], message: 'Unknown event' },
  { path: [], message: 'Too many webhooks' },
]);

describe('isApiError / isConflict / isUnavailable', () => {
  it('checks the class and the status', () => {
    const conflict = new ApiError(409, 'Stale');
    expect(isApiError(conflict)).toBe(true);
    expect(isApiError(conflict, 409)).toBe(true);
    expect(isApiError(conflict, 400)).toBe(false);
    expect(isApiError(new Error('x'))).toBe(false);
    expect(isConflict(conflict)).toBe(true);
    expect(isUnavailable(new ApiError(503, 'GitHub token missing'))).toBe(true);
    expect(isUnavailable(conflict)).toBe(false);
  });
});

describe('errorMessage', () => {
  it('uses the override texts for 409 / 503, else the message', () => {
    expect(errorMessage(new ApiError(409, 'Stale'), { conflict: QUESTION_CONFLICT_TEXT })).toBe(QUESTION_CONFLICT_TEXT);
    expect(errorMessage(new ApiError(409, 'Stale'))).toBe('Stale');
    expect(errorMessage(new ApiError(503, 'Down'), { unavailable: 'GitHub is not configured.' })).toBe(
      'GitHub is not configured.',
    );
    expect(errorMessage(new Error('Boom'), { conflict: 'x' })).toBe('Boom');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage(null)).toBe('');
    expect(errorMessage(undefined)).toBe('');
  });
});

describe('zodIssues / errorLines', () => {
  it('reads the zod issues of a 400', () => {
    expect(zodIssues(zod400)).toEqual([
      { path: 'url', message: 'Invalid URL' },
      { path: 'events.0', message: 'Unknown event' },
      { path: '', message: 'Too many webhooks' },
    ]);
    expect(zodIssues(new ApiError(409, 'Stale'))).toEqual([]);
    expect(zodIssues(new Error('x'))).toEqual([]);
  });

  it('turns issues into lines, else the message', () => {
    expect(errorLines(zod400)).toEqual(['url: Invalid URL', 'events.0: Unknown event', 'Too many webhooks']);
    expect(errorLines(new ApiError(500, 'Server error'))).toEqual(['Server error']);
    expect(errorLines(new Error('Boom'))).toEqual(['Boom']);
    expect(errorLines(null)).toEqual([]);
  });
});

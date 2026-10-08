import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
import { answerToSend, questionErrorMessage } from './questionActions';

describe('answerToSend', () => {
  it('trims the answer', () => expect(answerToSend('  yes  ', false)).toBe('yes'));
  it('sends nothing for blank text', () => expect(answerToSend('   ', false)).toBeNull());
  it('sends nothing while an answer or dismissal is in flight', () => expect(answerToSend('yes', true)).toBeNull());
});

describe('questionErrorMessage', () => {
  it('explains a 409 conflict', () => {
    expect(questionErrorMessage(new ApiError(409, 'conflict'))).toBe('Already answered or closed; refreshing.');
  });
  it('passes other messages through', () => {
    expect(questionErrorMessage(new Error('boom'))).toBe('boom');
    expect(questionErrorMessage(null)).toBe('');
  });
});

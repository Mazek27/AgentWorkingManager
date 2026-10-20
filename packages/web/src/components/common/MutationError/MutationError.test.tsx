import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
import { MutationError } from './MutationError';

const apiError = (status: number, message: string, details?: unknown) => new ApiError(status, message, details);

describe('MutationError', () => {
  it('renders nothing without an error', () => {
    expect(renderToStaticMarkup(<MutationError error={null} />)).toBe('');
    expect(renderToStaticMarkup(<MutationError error={undefined} />)).toBe('');
  });

  it('renders the message as a red alert line (sizes, prefix, className)', () => {
    expect(renderToStaticMarkup(<MutationError error={new Error('Boom')} />)).toBe(
      '<p role="alert" class="text-sm text-red-text">Boom</p>',
    );
    const html = renderToStaticMarkup(
      <MutationError error={new Error('Boom')} size="xs" prefix="Could not move the task: " className="mb-2" />,
    );
    expect(html).toContain('class="text-xs text-red-text mb-2"');
    expect(html).toContain('Could not move the task: Boom');
  });

  it('replaces 409 / 503 messages when asked', () => {
    expect(
      renderToStaticMarkup(<MutationError error={apiError(409, 'conflict')} conflict="Already answered." />),
    ).toContain('Already answered.');
    expect(
      renderToStaticMarkup(<MutationError error={apiError(503, 'down')} unavailable="GitHub is not configured." />),
    ).toContain('GitHub is not configured.');
    expect(renderToStaticMarkup(<MutationError error={apiError(409, 'conflict')} />)).toContain('conflict');
  });

  it('detailed: server 400 issues as a list', () => {
    const err = apiError(400, 'Invalid body', [
      { path: ['url'], message: 'Invalid URL' },
      { path: ['events'], message: 'Required' },
    ]);
    const html = renderToStaticMarkup(<MutationError error={err} detailed />);
    expect(html).toMatch(/^<ul role="alert"/);
    expect(html).toContain('<li>url: Invalid URL</li>');
    expect(html).toContain('<li>events: Required</li>');
  });
});

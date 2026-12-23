import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keys } from '@/api/keys';
import { createGrantOptions, revokeGrantOptions } from '@/api/queries';
import { testDecision as dec } from '@/test/decisions';
import { renderStatic } from '@/test/renderStatic';
import { GrantForm, GrantsPanel } from './GrantsPanel';

const grant = {
  topic: 'run-budget',
  limits: 'up to $5',
  validUntil: '2099-01-01T12:00:00.000Z',
  revokedAt: null,
  live: true,
};

afterEach(() => vi.unstubAllGlobals());

const stubFetch = () => {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

describe('GrantsPanel', () => {
  it('lists grants with topic, limits, expiry and state; only a live one can be revoked', () => {
    const data = [
      dec(1, 'accepted', { grant: { ...grant, topic: 'old', revokedAt: '2026-10-10T00:00:00.000Z', live: false } }),
      dec(2, 'accepted', { grant }),
      dec(3, 'accepted'),
    ];
    const html = renderStatic(<GrantsPanel projectId="p1" />, { data: [[keys.decisionsFor('p1'), data]] });
    expect(html).toContain('run-budget');
    expect(html).toContain('up to $5');
    expect(html).toContain('valid until 2099-01-01');
    expect(html).toContain('revoked');
    expect(html).toContain('aria-label="Revoke run-budget"');
    expect(html).not.toContain('aria-label="Revoke old"');
    expect(html).not.toContain('Title 3');
    expect(html).toContain('New grant');
  });

  it('has a labelled create form', () => {
    const html = renderStatic(<GrantForm projectId="p1" onDone={() => {}} />);
    for (const id of ['grant-topic', 'grant-limits', 'grant-until']) {
      expect(html).toContain(`for="${id}"`);
      expect(html).toContain(`id="${id}"`);
    }
  });

  it('creates and revokes through the grant endpoints', async () => {
    const fetch = stubFetch();
    const qc = new QueryClient();
    const input = { topic: 'run-budget', validUntil: grant.validUntil };
    await qc.getMutationCache().build(qc, createGrantOptions(qc, 'p1')).execute(input);
    await qc.getMutationCache().build(qc, revokeGrantOptions(qc)).execute({ id: 'd2', projectId: 'p1' });
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/projects/p1/grants', 'POST'],
      ['/api/decisions/d2/revoke', 'POST'],
    ]);
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual(input);
  });
});

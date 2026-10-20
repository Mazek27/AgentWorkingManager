import { useQuery } from '@tanstack/react-query';
import { useLocation, useParams } from 'react-router';
import { describe, expect, it } from 'vitest';
import { Tip } from '@/components/ui/Tooltip';
import { renderStatic, testQueryClient } from './renderStatic';

function Probe() {
  const { data } = useQuery({ queryKey: ['greeting'], queryFn: () => 'never fetched', enabled: false });
  const { pathname } = useLocation();
  const { taskId } = useParams();
  return (
    <Tip content="tip">
      <span>
        {String(data)} {pathname} {taskId ?? '-'}
      </span>
    </Tip>
  );
}

describe('renderStatic', () => {
  it('provides the QueryClient (seeded), router and TooltipProvider', () => {
    const html = renderStatic(<Probe />, {
      route: '/projects/p1/tasks/t1',
      path: '/projects/:projectId/tasks/:taskId',
      data: [[['greeting'], 'hello']],
    });
    expect(html).toContain('hello /projects/p1/tasks/t1 t1');
    expect(html).toContain('data-tip="tip"');
  });

  it('defaults to / without a route pattern', () => {
    expect(renderStatic(<Probe />)).toContain('undefined / -');
  });

  it('testQueryClient seeds data and does not retry', () => {
    const client = testQueryClient([[['a'], 1]]);
    expect(client.getQueryData(['a'])).toBe(1);
    expect(client.getDefaultOptions().queries?.retry).toBe(false);
  });
});

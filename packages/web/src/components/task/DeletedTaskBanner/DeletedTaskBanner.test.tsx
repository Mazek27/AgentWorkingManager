import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { DeletedTaskBanner } from './DeletedTaskBanner';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');
const task = (deletedAt: string | null) => ({ id: 't1', projectId: 'p1', deletedAt }) as unknown as TaskDetail;

describe('DeletedTaskBanner', () => {
  it('says how long the task has been in the trash as a RelativeTime, with Restore', () => {
    const html = renderStatic(<DeletedTaskBanner task={task('2026-10-08T10:00:00.000Z')} now={NOW} />);
    expect(html).toContain('role="status"');
    expect(html).toMatch(
      /In the trash since <time dateTime="2026-10-08T10:00:00.000Z"[^>]*>2h ago<\/time>\. It is hidden from the board/,
    );
    expect(html).toContain('>Restore</button>');
  });

  it('renders nothing for a task that is not in the trash', () => {
    expect(renderStatic(<DeletedTaskBanner task={task(null)} now={NOW} />)).toBe('');
  });
});

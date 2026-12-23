import type { TaskSummary } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { HandoffCard } from './HandoffCard';

const summary: TaskSummary = {
  changed: 'Did it.',
  files: ['src/a.ts', 'docs/b.md'],
  remaining: '',
  agentName: 'worker',
  createdAt: '2026-10-08T10:00:00.000Z',
} as TaskSummary;

describe('HandoffCard', () => {
  it('links the files to the chosen editor (same tab) when the project root is known', () => {
    const html = renderStatic(<HandoffCard summary={summary} project={{ rootPath: '/home/me/r' }} />);
    expect(html).toContain('href="vscode://file/home/me/r/src/a.ts"');
    expect(html).toContain('href="vscode://file/home/me/r/docs/b.md"');
    expect(/<a[^>]*href="vscode:[^>]*>/.exec(html)?.[0]).not.toContain('target=');
  });

  it('lists the files as plain text without a project', () => {
    const html = renderStatic(<HandoffCard summary={summary} />);
    expect(html).not.toContain('<a ');
    expect(html).toContain('>src/a.ts</span>');
  });

  it('shows the typed lists that are stated', () => {
    const html = renderStatic(
      <HandoffCard summary={{ ...summary, followUps: [], ownerActions: [{ text: 'Pay the invoice' }] }} />,
    );
    expect(html).toContain('Follow-ups');
    expect(html).toContain('Pay the invoice');
    expect(html).not.toContain('Not verified');
  });

  it('names the author: the agent, the named user of a human handoff, else the UI', () => {
    expect(renderStatic(<HandoffCard summary={summary} />)).toContain('by worker');
    const human = { ...summary, agentId: null, agentName: null, userId: 'u1', userName: 'Karol' };
    expect(renderStatic(<HandoffCard summary={human} />)).toContain('by Karol');
    expect(renderStatic(<HandoffCard summary={{ ...human, userId: null, userName: null }} />)).toContain('by you (UI)');
  });

  it('offers the versions of a task with earlier handoffs and starts on the latest', () => {
    const row = (id: string) => ({ ...summary, id, agentId: null, userName: null, changed: `old ${id}` });
    const html = renderStatic(
      <HandoffCard
        summary={summary}
        taskId="t"
        footer={({ earlier, versions }) => (
          <b>{`${versions?.index}/${versions?.count}/${earlier ? 'earlier' : 'latest'}`}</b>
        )}
      />,
      { data: [[keys.taskHandoffs('t'), { handoffs: [row('1'), row('2')], events: [] }]] },
    );
    expect(html).toContain('<b>1/2/latest</b>');
    expect(html).toContain('Did it.');
  });
});

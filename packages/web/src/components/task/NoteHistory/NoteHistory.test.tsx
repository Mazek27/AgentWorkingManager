import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { NoteHistory } from './NoteHistory';

describe('NoteHistory', () => {
  it('renders nothing while closed in the controlled form', () => {
    expect(renderStatic(<NoteHistory taskId="t1" projectId="p1" currentNotes={null} open={false} />)).toBe('');
  });

  it('has its own History toggle in the uncontrolled form (subtask details)', () => {
    const html = renderStatic(<NoteHistory taskId="t1" projectId="p1" subtaskId="s1" currentNotes={null} />);
    expect(html).toMatch(
      /<button type="button" class="rounded border border-line-input[^"]*" aria-expanded="false"[^>]*data-tip="Show earlier versions of the notes">History<\/button>/,
    );
  });

  it('lists the versions with Copy / Restore, Restore disabled for the current text', () => {
    const versions = [
      {
        id: 'v1',
        taskId: 't1',
        subtaskId: null,
        body: 'Current text',
        agentId: null,
        agentName: null,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'v2',
        taskId: 't1',
        subtaskId: null,
        body: 'Older text',
        agentId: 'ag1',
        agentName: 'agent-1',
        createdAt: new Date().toISOString(),
      },
    ];
    const html = renderStatic(<NoteHistory taskId="t1" projectId="p1" currentNotes="Current text" open />, {
      data: [[keys.noteVersions('t1'), versions]],
    });
    expect(html).toContain('replaced by <span class="font-medium text-fg-body">you (UI)</span>');
    expect(html).toContain('replaced by <span class="font-medium text-fg-body">agent-1</span>');
    expect(html).toMatch(/data-tip="Same as the current notes"[^>]*><button[^>]*disabled="">Restore</);
    expect(html).toMatch(/data-tip="Replace the current notes with this version">Restore</);
    expect(html.match(/>Copy</g)).toHaveLength(2);
  });
});

import { describe, expect, it } from 'vitest';
import {
  assigneesText,
  capIssues,
  describeCounts,
  detectSource,
  exportFileName,
  exportQuery,
  fileNameFromDisposition,
  importFieldLabel,
  issueText,
  warningsText,
} from './importExport';

const counts = {
  rows: 10,
  tasks: 9,
  subtasks: 1,
  byStatus: {},
  labelsNew: [{ name: 'a', color: 'blue' as const }],
  labelsExisting: 0,
  milestonesNew: ['M1', 'M2'],
  milestonesExisting: 0,
  blockedByEdges: 0,
  duplicateTitles: 0,
  skipped: 0,
};

describe('export helpers', () => {
  it('builds the query string', () => {
    expect(exportQuery({ format: 'csv', scope: 'open', includeArchived: false, documents: true })).toBe(
      '?format=csv&scope=open&includeArchived=false&documents=true',
    );
  });

  it('names the file by slug and date', () => {
    const d = new Date('2026-10-13T10:00:00Z');
    expect(exportFileName('Agent Working Manager', 'json', d)).toBe('agent-working-manager-tasks-2026-10-13.json');
    expect(exportFileName('!!!', 'csv', d)).toBe('tasks-2026-10-13.csv');
  });

  it('reads the Content-Disposition file name', () => {
    expect(fileNameFromDisposition('attachment; filename="x-tasks.json"')).toBe('x-tasks.json');
    expect(fileNameFromDisposition("attachment; filename*=UTF-8''a%20b.csv")).toBe('a b.csv');
    expect(fileNameFromDisposition(null)).toBeNull();
  });
});

describe('detectSource', () => {
  it('recognises AWM exports, Trello boards and falls back to CSV', () => {
    expect(detectSource('a.json', JSON.stringify({ format: 'awm-export', tasks: [] }))).toBe('awm-json');
    expect(detectSource('b.json', JSON.stringify({ cards: [], lists: [] }))).toBe('trello');
    expect(detectSource('c.json', '{"other":1}')).toBe('csv');
    expect(detectSource('d.csv', 'title,status\nA,todo')).toBe('csv');
    expect(detectSource('e.json', '{broken')).toBe('csv');
  });
});

describe('describeCounts', () => {
  it('lists tasks, subtasks, new labels and milestones', () => {
    expect(describeCounts({ counts })).toBe('9 tasks, 1 subtask, 1 new label, 2 new milestones');
  });

  it('prefers the created numbers of a real run', () => {
    expect(describeCounts({ counts, created: { tasks: 9, subtasks: 1, labels: 0, milestones: 0, taskIds: [] } })).toBe(
      '9 tasks, 1 subtask',
    );
  });
});

describe('misc', () => {
  it('caps issue lists', () => {
    expect(capIssues([1, 2, 3], 8, 2)).toEqual({ shown: [1, 2], more: 6 });
    expect(capIssues([1], 1)).toEqual({ shown: [1], more: 0 });
  });

  it('describes the tasks assigned by agent name', () => {
    expect(assigneesText(1, true)).toBe('1 open task will be assigned to the agent with the same name.');
    expect(assigneesText(3, false)).toBe('3 open tasks were assigned to the agent with the same name.');
    expect(assigneesText(1, false)).toBe('1 open task was assigned to the agent with the same name.');
  });

  it('counts the warnings of a finished import in the right number', () => {
    expect(warningsText(1)).toBe('1 warning was reported during the import.');
    expect(warningsText(15)).toBe('15 warnings were reported during the import.');
  });

  it('formats issues and field labels', () => {
    expect(issueText({ row: 3, message: 'bad' })).toBe('Row 3: bad');
    expect(issueText({ message: 'bad' })).toBe('bad');
    expect(importFieldLabel('blocked_by')).toBe('Blocked by');
    expect(importFieldLabel('field:Team')).toBe('Custom field: Team');
  });
});

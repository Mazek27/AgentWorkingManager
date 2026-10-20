import type { ImportResult } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ColumnMapping, TrelloOptions } from './ColumnMapping';
import { ImportBody } from './ImportBody';
import { ImportDialog } from './ImportDialog';
import { ImportPreview } from './ImportPreview';

const result: ImportResult = {
  source: 'csv',
  dryRun: true,
  ok: true,
  detected: { preset: 'jira' },
  columns: [
    { index: 0, header: 'Summary', field: 'title', sample: ['A', 'B', 'C'] },
    { index: 1, header: 'Status', field: 'status', sample: ['To Do'] },
    { index: 2, header: 'Team', field: null, sample: ['x'] },
  ],
  statusValues: [{ value: 'To Do', count: 2, mapsTo: 'todo' }],
  counts: {
    rows: 3,
    tasks: 3,
    subtasks: 0,
    byStatus: { todo: 3 },
    labelsNew: [{ name: 'api', color: 'blue' }],
    labelsExisting: 0,
    milestonesNew: ['v1'],
    milestonesExisting: 0,
    blockedByEdges: 0,
    duplicateTitles: 2,
    skipped: 0,
  },
  sample: [{ title: 'First task', status: 'todo', priority: 'p2', labels: ['api'], milestone: 'v1', subtasks: 0 }],
  warnings: Array.from({ length: 12 }, (_, i) => ({ row: i + 2, message: `warn ${i}` })),
  warningCount: 15,
  errors: [],
  errorCount: 0,
};

describe('ImportDialog', () => {
  it('renders nothing but the closed dialog', () => {
    expect(renderStatic(<ImportDialog projectId="p1" open={false} onOpenChange={() => {}} />)).not.toContain(
      'Import tasks',
    );
  });

  it('starts at the file step with a Choose file button and a disabled Next', () => {
    const html = renderStatic(<ImportBody projectId="p1" onClose={() => {}} />);
    expect(html).toContain('>Choose file</button>');
    expect(html).toContain('type="file"');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Next<\/button>/);
    expect(html).toContain('1. File');
  });
});

describe('ColumnMapping', () => {
  const html = renderStatic(<ColumnMapping result={result} options={{}} onColumn={() => {}} onStatus={() => {}} />);

  it('shows the detected preset, a row per column with samples and a select each', () => {
    expect(html).toContain('Detected: Jira');
    expect(html).toContain('>Summary<');
    expect(html).toContain('aria-label="Import column Team as"');
    expect(html).toContain('Ignore');
    expect(html).toContain('>Title<');
    expect(html).toContain('overflow-x-auto');
  });

  it('state chips: Detected with a dot, mapped / skip per column, unknown status values as an amber Alert', () => {
    expect(html).toContain('size-1.5');
    expect(html).toContain('>mapped</span>');
    expect(html).toContain('>skip</span>');
    expect(html).not.toContain('unknown value');
    const unknown = { ...result, statusValues: [{ value: 'Weird', count: 1, mapsTo: null }] } as ImportResult;
    expect(
      renderStatic(<ColumnMapping result={unknown} options={{}} onColumn={() => {}} onStatus={() => {}} />),
    ).toContain('1 unknown value</span>');
  });

  it('lists the status values with a select', () => {
    expect(html).toContain('aria-label="Status for To Do"');
  });
});

describe('TrelloOptions', () => {
  it('shows the lists, the archived toggle and the checklist select', () => {
    const t = {
      ...result,
      source: 'trello' as const,
      statusValues: [{ value: 'Doing', count: 1, mapsTo: 'in_progress' as const }],
    };
    const html = renderStatic(<TrelloOptions result={t} options={{ includeClosed: true }} onChange={() => {}} />);
    expect(html).toContain('Trello list');
    expect(html).toContain('Include archived cards and lists');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('Checklists become');
  });
});

describe('ImportPreview', () => {
  it('shows counts, new label / milestone chips, the duplicate option, capped warnings and the sample', () => {
    const html = renderStatic(
      <ImportPreview result={result} skipDuplicateTitles={false} onSkipDuplicateTitles={() => {}} />,
    );
    expect(html).toContain('3 tasks');
    expect(html).toContain('Label: api');
    expect(html).toContain('>v1<');
    expect(html).toContain('Skip tasks whose title already exists');
    expect(html).toContain('Warnings (15)');
    expect(html).toContain('and 5 more');
    expect(html).toContain('First task');
  });

  it('shows how many open tasks the preview assigns by agent name', () => {
    expect(
      renderStatic(<ImportPreview result={result} skipDuplicateTitles={false} onSkipDuplicateTitles={() => {}} />),
    ).not.toContain('assigned to the agent');
    const mapped: ImportResult = { ...result, counts: { ...result.counts, assigneesMapped: 2 } };
    const html = renderStatic(
      <ImportPreview result={mapped} skipDuplicateTitles={false} onSkipDuplicateTitles={() => {}} />,
    );
    expect(html).toContain('2 open tasks will be assigned to the agent with the same name.');
  });

  it('says nothing is imported while there are errors', () => {
    const bad: ImportResult = { ...result, ok: false, errors: [{ row: 4, message: 'no title' }], errorCount: 1 };
    const html = renderStatic(
      <ImportPreview result={bad} skipDuplicateTitles={false} onSkipDuplicateTitles={() => {}} />,
    );
    expect(html).toContain('Nothing will be imported');
    expect(html).toContain('Row 4: no title');
  });
});

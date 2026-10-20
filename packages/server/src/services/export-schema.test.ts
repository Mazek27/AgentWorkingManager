import {
  EXPORT_FORMAT,
  EXPORT_VERSION,
  ExportEnvelopeSchema,
  ExportTasksQuery,
  ImportRequest,
  ImportResultSchema,
} from '@awm/shared';
import { describe, expect, it } from 'vitest';

describe('export / import schemas', () => {
  it('parses a hand-written envelope and keeps unknown keys at every level', () => {
    const env = ExportEnvelopeSchema.parse({
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      futureTop: { a: 1 },
      tasks: [
        {
          ref: 't1',
          title: 'One',
          status: 'todo',
          parentRef: 'x',
          subtasks: [{ title: 'S', status: 'done', extra: true }],
          links: { files: ['a.ts'], issues: ['1'] },
        },
        { ref: 't2', title: 'Two', status: 'done' },
      ],
    });
    expect(env.futureTop).toEqual({ a: 1 });
    expect(env.tasks[0]!.parentRef).toBe('x');
    expect(env.tasks[0]!.subtasks![0]!.extra).toBe(true);
    expect(env.tasks[1]!.labels).toBeUndefined();
  });

  it('rejects a foreign format or a missing tasks array', () => {
    expect(ExportEnvelopeSchema.safeParse({ format: 'other', version: 1, tasks: [] }).success).toBe(false);
    expect(ExportEnvelopeSchema.safeParse({ format: EXPORT_FORMAT, version: 1 }).success).toBe(false);
  });

  it('parses the export query with defaults and empty values', () => {
    expect(ExportTasksQuery.parse({})).toEqual({
      format: 'json',
      scope: 'all',
      includeArchived: true,
      documents: false,
    });
    expect(
      ExportTasksQuery.parse({ format: 'csv', scope: 'open', includeArchived: 'false', documents: 'true' }),
    ).toEqual({
      format: 'csv',
      scope: 'open',
      includeArchived: false,
      documents: true,
    });
    expect(ExportTasksQuery.parse({ format: '', scope: '' }).format).toBe('json');
    expect(ExportTasksQuery.safeParse({ scope: 'x' }).success).toBe(false);
  });

  it('accepts base, later and custom import fields in a column mapping', () => {
    const r = ImportRequest.parse({
      source: 'csv',
      content: 'a',
      dryRun: true,
      options: { columns: ['title', null, 'parent', 'field:Customer'], delimiter: '\t' },
    });
    expect(r.options!.columns).toHaveLength(4);
    expect(
      ImportRequest.safeParse({ source: 'csv', content: 'a', dryRun: true, options: { columns: ['nope'] } }).success,
    ).toBe(false);
  });

  it('parses an import result', () => {
    const r = ImportResultSchema.parse({
      source: 'csv',
      dryRun: true,
      ok: true,
      counts: {
        rows: 1,
        tasks: 1,
        subtasks: 0,
        byStatus: { todo: 1 },
        labelsNew: [{ name: 'a', color: 'blue' }],
        labelsExisting: 0,
        milestonesNew: [],
        milestonesExisting: 0,
        blockedByEdges: 0,
        duplicateTitles: 0,
        skipped: 0,
      },
      sample: [],
      warnings: [],
      warningCount: 0,
      errors: [],
      errorCount: 0,
    });
    expect(r.ok).toBe(true);
  });
});

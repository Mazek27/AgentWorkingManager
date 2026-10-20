import type { DocumentMeta, DocumentVersionMeta, TaskDocument } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { documentUrl } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { DocumentPreview, versionOptions } from './DocumentPreview';
import { documentMetaText, documentType, supersededDocumentIds } from './DocumentRow';
import { DocumentsCard, deleteDocumentText } from './DocumentsCard';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');

const doc = (over: Partial<DocumentMeta> = {}): DocumentMeta => ({
  id: 'd1',
  taskId: 't1',
  subtaskId: null,
  name: 'spec.md',
  size: 1536,
  version: 3,
  agentId: 'a1',
  agentName: 'alice',
  userId: null,
  userName: null,
  createdAt: '2026-10-08T10:00:00.000Z',
  updatedAt: '2026-10-08T11:55:00.000Z',
  ...over,
});

const task = (documents: DocumentMeta[]) =>
  ({
    id: 't1',
    projectId: 'p1',
    documents,
    subtasks: [{ id: 's1', title: 'Write tests' }],
  }) as unknown as TaskDetail;

const versions: DocumentVersionMeta[] = [
  {
    version: 3,
    size: 1536,
    agentId: 'a1',
    agentName: 'alice',
    userId: null,
    userName: null,
    createdAt: '2026-10-08T11:55:00.000Z',
  },
  {
    version: 2,
    size: 900,
    agentId: null,
    agentName: null,
    userId: null,
    userName: null,
    createdAt: '2026-10-08T11:00:00.000Z',
  },
  {
    version: 1,
    size: 700,
    agentId: null,
    agentName: null,
    userId: 'u1',
    userName: 'Karol',
    createdAt: '2026-10-08T10:00:00.000Z',
  },
];

describe('DocumentsCard', () => {
  it('lists each document with version, size, author, age, subtask and its actions', () => {
    const html = renderStatic(
      <DocumentsCard
        task={task([doc(), doc({ id: 'd2', name: 'plan.md', subtaskId: 's1', version: 1, size: 10, agentName: null })])}
        now={NOW}
      />,
    );
    expect(html).toContain('id="documents-heading"');
    expect(html).toContain('2 documents');
    expect(html).toContain('aria-label="Documents"');
    expect(html).toMatch(/aria-expanded="false" aria-controls="doc-d1-preview"[^>]*>spec\.md<\/button>/);
    expect(html).toContain('v3 · 1.5 KB</span>');
    expect(html).toContain('>md</span>');
    expect(html).toContain('alice');
    expect(html).toContain('5m ago');
    expect(html).toContain('v1 · 10 B</span>');
    expect(html).toContain('You');
    expect(html).toContain('on &quot;Write tests&quot;');
    expect(html).toContain('href="/api/documents/d1?raw=1"');
    expect(html).toContain('data-tip="Download the Markdown file"');
    expect(html).toContain('>Preview</button>');
    expect(html).toContain('>Delete</button>');
  });

  it('hides Delete in the read-only (trash) view and renders nothing without documents', () => {
    expect(renderStatic(<DocumentsCard task={task([doc()])} readOnly now={NOW} />)).not.toContain('>Delete</button>');
    expect(renderStatic(<DocumentsCard task={task([])} now={NOW} />)).toBe('');
  });

  it('greys out an older upload of the same name on another target with a muted Meta superseded chip', () => {
    const older = doc({ id: 'd2', subtaskId: 's1', version: 1, updatedAt: '2026-10-08T09:00:00.000Z' });
    const html = renderStatic(
      <DocumentsCard task={task([doc(), older, doc({ id: 'd3', name: 'plan.md' })])} now={NOW} />,
    );
    expect(html.match(/>superseded<\/span>/g)).toHaveLength(1);
    expect(html).toMatch(/aria-controls="doc-d2-preview"[^>]*>spec\.md<\/button>[\s\S]*?superseded<\/span>/);
    // No row opacity: the chip text stays readable (AWM-453).
    expect(html).not.toContain('opacity-70');
    expect(html).toMatch(
      /bg-chip text-muted"[^>]*data-tip="A newer upload of spec\.md is attached to this task">superseded</,
    );
    expect(
      renderStatic(<DocumentsCard task={task([doc(), doc({ id: 'd3', name: 'plan.md' })])} now={NOW} />),
    ).not.toContain('superseded');
  });

  it('formats the meta line, the delete text and the document URLs', () => {
    expect(documentMetaText(doc())).toBe('v3 · 1.5 KB · alice');
    expect(documentMetaText(doc({ agentId: null, agentName: null, userId: 'u1', userName: 'Karol' }))).toBe(
      'v3 · 1.5 KB · Karol',
    );
    expect(deleteDocumentText('spec.md')).toContain('"spec.md" and all its kept versions');
    expect(documentUrl('d 1')).toBe('/api/documents/d%201');
    expect(documentUrl('d1', 2)).toBe('/api/documents/d1?version=2');
    expect(documentUrl('d1', 2, true)).toBe('/api/documents/d1?version=2&raw=1');
  });
});

describe('supersededDocumentIds', () => {
  it('keeps the newest upload per name (updatedAt, then version) and marks the rest', () => {
    const a = doc({ id: 'a', updatedAt: '2026-10-08T10:00:00.000Z' });
    const b = doc({ id: 'b', subtaskId: 's1', updatedAt: '2026-10-08T11:00:00.000Z' });
    const c = doc({ id: 'c', name: 'plan.md' });
    expect([...supersededDocumentIds([a, b, c])]).toEqual(['a']);
    const tieOld = doc({ id: 'x', version: 1 });
    const tieNew = doc({ id: 'y', subtaskId: 's1', version: 2 });
    expect([...supersededDocumentIds([tieNew, tieOld])]).toEqual(['x']);
    expect(supersededDocumentIds([c]).size).toBe(0);
  });
});

describe('documentType', () => {
  it('is the lowercase extension, md without one', () => {
    expect(documentType('Spec.PDF')).toBe('pdf');
    expect(documentType('notes')).toBe('md');
  });
});

describe('DocumentPreview', () => {
  it('labels the versions newest first, the current one marked', () => {
    expect(versionOptions(doc(), undefined, NOW)).toEqual([{ value: '3', label: 'v3 · current' }]);
    expect(versionOptions(doc(), versions, NOW).map((o) => o.label)).toEqual([
      'v3 · current',
      'v2 · You · 1h ago',
      'v1 · Karol · 2h ago',
    ]);
  });

  it('renders the loaded content with the version picker and the Rendered / Raw toggle', () => {
    const content: TaskDocument = { ...doc(), content: '# Spec body' };
    const html = renderStatic(<DocumentPreview id="p" doc={doc()} version={3} now={NOW} onPickVersion={() => {}} />, {
      data: [
        [keys.document('d1', 3), content],
        [keys.documentVersions('t1', 'd1'), versions],
      ],
    });
    expect(html).toContain('aria-label="Version of spec.md"');
    expect(html).toContain('v3 · current');
    expect(html).toContain('Rendered');
    expect(html).toContain('Spec body');
    expect(html).not.toContain('superseded');
  });

  it('marks an older picked version superseded', () => {
    const html = renderStatic(<DocumentPreview id="p" doc={doc()} version={2} now={NOW} onPickVersion={() => {}} />, {
      data: [[keys.documentVersions('t1', 'd1'), versions]],
    });
    expect(html).toContain('data-tip="v3 is the current version"');
    expect(html).toContain('>superseded</span>');
  });

  it('shows no version picker for a first version and a loading line before the content arrives', () => {
    const html = renderStatic(
      <DocumentPreview id="p" doc={doc({ version: 1 })} version={1} now={NOW} onPickVersion={() => {}} />,
    );
    expect(html).not.toContain('Version of');
    expect(html).toContain('Loading...');
  });
});

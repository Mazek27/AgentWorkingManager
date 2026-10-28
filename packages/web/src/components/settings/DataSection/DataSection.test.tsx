import { DEFAULT_PROJECT_GATES, type Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { DataSection } from './DataSection';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  definitionOfDone: [],
  reviewRequired: false,
  requireCriteria: false,
  visibility: 'open',
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
  wipLimit: 0,
  prMergeAction: 'none',
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const render = () => renderStatic(<DataSection project={project} />, { data: [[keys.projects(), []]] });

describe('DataSection', () => {
  it('has the #data and #export anchors and the Data heading', () => {
    const html = render();
    expect(html).toContain('id="data"');
    expect(html).toContain('id="export"');
    expect(html).toContain('>Data</h2>');
  });

  it('offers the task export with format / scope selects, options and a Download button', () => {
    const html = render();
    expect(html).toContain('Export all tasks');
    expect(html).toContain('aria-label="Export format"');
    expect(html).toContain('aria-label="Export scope"');
    expect(html).toContain('JSON');
    expect(html).toContain('All tasks');
    expect(html).toContain('aria-label="Include archived tasks"');
    expect(html).toContain('aria-label="Include task documents"');
    expect(html).toContain('>Download</button>');
  });

  it('keeps the import, changelog and archived / trash rows', () => {
    const html = render();
    expect(html).toContain('>Import tasks</button>');
    expect(html).toContain('>Export changelog</button>');
    expect(html).toContain('Show archived');
    expect(html).toContain('Open trash');
  });

  it('has the Import from another AWM card', () => {
    const html = render();
    expect(html).toContain('id="import-remote"');
    expect(html).toContain('Import from another AWM');
  });
});

import { describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_GATES, type Project } from '@awm/shared';
import { renderStatic } from '@/test/renderStatic';
import { GatesForm, GatesSection } from './GatesSection';
import { buildGatesPatch, gatesToForm, parseGlobs } from './gatesForm';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 45, onTaskDone: true },
  wipLimit: 0,
  definitionOfDone: [],
  reviewRequired: false,
  requireCriteria: false,
  visibility: 'open',
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  prMergeAction: 'none',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const base = gatesToForm(DEFAULT_PROJECT_GATES);

describe('GatesSection', () => {
  it('renders the defaults in the #gates section', () => {
    const html = renderStatic(<GatesSection project={project} />);
    expect(html).toContain('id="gates"');
    expect(html).toContain('>Gates</h2>');
    expect(html).toContain('Run gates');
    expect(html).toContain('placeholder="auto (origin/HEAD)"');
    expect(html).toContain('**/pnpm-lock.yaml');
    expect(html).toContain('**/*.test.*');
    expect(html).toContain('value="600"');
    expect(html).toContain('Only admins can change it.');
    expect(/<button[^>]*type="submit"[^>]*>Save<\/button>/.exec(html)?.[0]).toContain('disabled=""');
  });

  it('shows a save error (403) through MutationError', () => {
    const html = renderStatic(
      <GatesForm project={project} pending={false} error={new Error('Forbidden: only an admin can change gate commands')} onSave={() => {}} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Forbidden: only an admin can change gate commands');
  });
});

describe('buildGatesPatch', () => {
  it('nothing changed: empty patch, no problems', () => {
    expect(buildGatesPatch(DEFAULT_PROJECT_GATES, base)).toEqual({ patch: {}, problems: {} });
  });

  it('sends only the edited keys (max lines + protected paths)', () => {
    const { patch, problems } = buildGatesPatch(DEFAULT_PROJECT_GATES, { ...base, maxLines: '600', protectedPaths: ' deploy/** \n\n' });
    expect(problems).toEqual({});
    expect(patch).toEqual({ maxLines: 600, protectedPaths: ['deploy/**'] });
  });

  it('empty build command / limits become null', () => {
    const cur = { ...DEFAULT_PROJECT_GATES, buildCommand: 'pnpm build', maxFiles: 20 };
    const { patch } = buildGatesPatch(cur, { ...gatesToForm(cur), buildCommand: '  ', maxFiles: '' });
    expect(patch).toEqual({ buildCommand: null, maxFiles: null });
  });

  it('validates limits like the schema', () => {
    const { patch, problems } = buildGatesPatch(DEFAULT_PROJECT_GATES, {
      ...base,
      maxLines: '0',
      commandTimeoutSec: '5',
      testPathPatterns: Array.from({ length: 51 }, (_, i) => `a${i}`).join('\n'),
    });
    expect(Object.keys(problems).sort()).toEqual(['commandTimeoutSec', 'maxLines', 'testPathPatterns']);
    expect(patch).toEqual({});
  });

  it('steps and mode', () => {
    expect(buildGatesPatch(DEFAULT_PROJECT_GATES, { ...base, mode: 'block', steps: ['pr-merge', 'push'] }).patch).toEqual({
      mode: 'block',
      steps: ['push', 'pr-merge'],
    });
  });

  it('parseGlobs trims and drops blank lines', () => {
    expect(parseGlobs('  a/**\n\n b \n')).toEqual(['a/**', 'b']);
  });
});

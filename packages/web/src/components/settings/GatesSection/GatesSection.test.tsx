import { DEFAULT_PROJECT_GATES, DEFAULT_REVIEW_GATE, type Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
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
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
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

  it('renders the Review group with its defaults', () => {
    const html = renderStatic(<GatesSection project={project} />);
    for (const text of [
      'Require a second-model review',
      'Security',
      'Correctness',
      'Anything',
      'Auto (by diff size)',
      'Tolerated severity',
      'Highest severity of a confirmed finding that still passes',
      'The agent runs /awm:awm-review',
    ]) {
      expect(html).toContain(text);
    }
  });

  it('explains a refused gate command change (403)', () => {
    const html = renderStatic(
      <GatesForm
        project={project}
        pending={false}
        error={new ApiError(403, 'Forbidden: only an admin can change gate commands')}
        onSave={() => {}}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Forbidden: only an admin can change gate commands');
    expect(html).toContain('Nothing was saved.');
    expect(html).toContain('only a browser on the board host can');
  });

  it('adds no explanation to another error', () => {
    const html = renderStatic(
      <GatesForm project={project} pending={false} error={new ApiError(403, 'Forbidden origin')} onSave={() => {}} />,
    );
    expect(html).toContain('Forbidden origin');
    expect(html).not.toContain('Nothing was saved.');
  });
});

describe('buildGatesPatch', () => {
  it('nothing changed: empty patch, no problems', () => {
    expect(buildGatesPatch(DEFAULT_PROJECT_GATES, base)).toEqual({ patch: {}, problems: {} });
  });

  it('sends only the edited keys (max lines + protected paths)', () => {
    const { patch, problems } = buildGatesPatch(DEFAULT_PROJECT_GATES, {
      ...base,
      maxLines: '600',
      protectedPaths: ' deploy/** \n\n',
    });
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
    expect(
      buildGatesPatch(DEFAULT_PROJECT_GATES, { ...base, mode: 'block', steps: ['pr-merge', 'push'] }).patch,
    ).toEqual({
      mode: 'block',
      steps: ['push', 'pr-merge'],
    });
  });

  it('review: untouched (absent = defaults) sends nothing', () => {
    expect(buildGatesPatch(DEFAULT_PROJECT_GATES, base).patch.review).toBeUndefined();
  });

  it('review: sends the complete object when any part changed', () => {
    const { patch } = buildGatesPatch(DEFAULT_PROJECT_GATES, {
      ...base,
      reviewEnabled: true,
      reviewFocus: 'security',
      reviewModel: 'opus',
    });
    expect(patch).toEqual({
      review: { enabled: true, focus: 'security', model: 'opus', maxFindingsSeverity: 'low', steps: ['pr-merge'] },
    });
  });

  it('review: Auto model is null and steps keep the canonical order', () => {
    const cur = {
      ...DEFAULT_PROJECT_GATES,
      review: { ...DEFAULT_REVIEW_GATE, enabled: true, model: 'haiku' as const },
    };
    const { patch } = buildGatesPatch(cur, { ...gatesToForm(cur), reviewModel: '', reviewSteps: ['pr-merge', 'push'] });
    expect(patch.review).toEqual({
      enabled: true,
      focus: 'any',
      model: null,
      maxFindingsSeverity: 'low',
      steps: ['push', 'pr-merge'],
    });
  });

  it('parseGlobs trims and drops blank lines', () => {
    expect(parseGlobs('  a/**\n\n b \n')).toEqual(['a/**', 'b']);
  });
});

import type { GithubIssueSummary } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { IssueRow } from './IssueRow';

const issue = {
  number: 7,
  title: 'Crash on save',
  url: 'https://github.com/o/r/issues/7',
  state: 'open',
  labels: ['bug', 'help wanted'],
  taskId: null,
} as unknown as GithubIssueSummary;

describe('IssueRow', () => {
  it('renders each label as a Badge chip', () => {
    const html = renderStatic(
<IssueRow projectId="p1" issue={issue} checked={false} onToggle={() => {}} />);
    expect(html).toMatch(/<span class="[^"]*rounded-full[^"]*bg-chip[^"]*">bug<\/span>/);
    expect(html).toContain('help wanted');
  });
});

import { describe, expect, it } from 'vitest';
import { changelogFileName, changelogSearch, EMPTY_CHANGELOG_PARAMS, isChangelogRangeInvalid } from './changelog';

describe('changelogSearch', () => {
  it('always asks for markdown and adds only the set params', () => {
    expect(changelogSearch(EMPTY_CHANGELOG_PARAMS)).toBe('?format=md');
    expect(changelogSearch({ since: '2026-03-01', until: '2026-03-31', includeSubtasks: true })).toBe(
      '?format=md&since=2026-03-01&until=2026-03-31&includeSubtasks=true',
    );
    expect(changelogSearch({ since: '', until: '2026-03-31', includeSubtasks: false })).toBe(
      '?format=md&until=2026-03-31',
    );
  });
});

describe('isChangelogRangeInvalid', () => {
  it('flags since after until only when both are set', () => {
    expect(isChangelogRangeInvalid({ since: '2026-03-02', until: '2026-03-01', includeSubtasks: false })).toBe(true);
    expect(isChangelogRangeInvalid({ since: '2026-03-01', until: '2026-03-01', includeSubtasks: false })).toBe(false);
    expect(isChangelogRangeInvalid({ since: '2026-03-02', until: '', includeSubtasks: false })).toBe(false);
  });
});

describe('changelogFileName', () => {
  it('slugifies the project name', () => {
    expect(changelogFileName('AgentWorkingManager')).toBe('agentworkingmanager-changelog.md');
    expect(changelogFileName('  My Project: v2! ')).toBe('my-project-v2-changelog.md');
    expect(changelogFileName('Café Déjà vu')).toBe('cafe-deja-vu-changelog.md');
    expect(changelogFileName('***')).toBe('changelog.md');
  });
});

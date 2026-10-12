import { describe, expect, it } from 'vitest';
import {
  INBOX_DIGEST_AGENT_TYPE,
  LIGHT_AGENT_TYPES,
  TOOLLESS_AGENT_TYPES,
  isToollessAgentType,
  lightAgentType,
  sameAgentType,
} from '../hooks/scripts/agent-types.mjs';

describe('agent-types', () => {
  it('exports the light and tool-less agent types', () => {
    expect(LIGHT_AGENT_TYPES).toEqual(['awm:inbox-digest', 'awm:test-runner']);
    expect(INBOX_DIGEST_AGENT_TYPE).toBe('awm:inbox-digest');
    expect(TOOLLESS_AGENT_TYPES).toEqual(['claude-code-guide', 'statusline-setup']);
  });

  it('lightAgentType matches with or without the awm prefix, case-insensitive, never another plugin', () => {
    for (const t of ['awm:inbox-digest', 'inbox-digest', 'AWM:Inbox-Digest', 'plugin:awm:inbox-digest', ' awm : inbox-digest ']) {
      expect(lightAgentType(t), t).toBe('awm:inbox-digest');
    }
    expect(lightAgentType('awm:test-runner')).toBe('awm:test-runner');
    for (const t of ['other:inbox-digest', 'awm:reviewer', 'general-purpose', '', null, undefined, 'awm:']) {
      expect(lightAgentType(t), String(t)).toBeNull();
    }
    expect(sameAgentType('test-runner', 'awm:test-runner')).toBe(true);
  });

  it('isToollessAgentType: exact built-in names only', () => {
    expect(isToollessAgentType('claude-code-guide')).toBe(true);
    expect(isToollessAgentType('Statusline-Setup')).toBe(true);
    expect(isToollessAgentType('general-purpose')).toBe(false);
    expect(isToollessAgentType('awm:claude-code-guide')).toBe(false);
    expect(isToollessAgentType(undefined)).toBe(false);
  });
});

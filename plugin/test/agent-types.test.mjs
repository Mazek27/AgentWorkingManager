import { describe, expect, it } from 'vitest';
import {
  INBOX_DIGEST_AGENT_TYPE,
  inboxAdvice,
  isToollessAgentType,
  LIGHT_AGENT_TYPES,
  lightAgentType,
  sameAgentType,
  TOOLLESS_AGENT_TYPES,
} from '../hooks/scripts/agent-types.mjs';

describe('agent-types', () => {
  it('exports the light and tool-less agent types', () => {
    expect(LIGHT_AGENT_TYPES).toEqual(['awm:inbox-digest', 'awm:test-runner', 'awm:board-review', 'awm:reviewer']);
    expect(lightAgentType('board-review')).toBe('awm:board-review');
    expect(INBOX_DIGEST_AGENT_TYPE).toBe('awm:inbox-digest');
    expect(TOOLLESS_AGENT_TYPES).toEqual(['claude-code-guide', 'statusline-setup']);
  });

  it('lightAgentType matches with or without the awm prefix, case-insensitive, never another plugin', () => {
    for (const t of [
      'awm:inbox-digest',
      'inbox-digest',
      'AWM:Inbox-Digest',
      'plugin:awm:inbox-digest',
      ' awm : inbox-digest ',
    ]) {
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

describe('inboxAdvice', () => {
  it('keeps read_messages up to the threshold, suggests the digest agent above it, never with threshold 0', () => {
    expect(inboxAdvice(10, 10, 'a1', 't1')).toBe('Call read_messages and act on them');
    expect(inboxAdvice(500, 0, 'a1', 't1')).toBe('Call read_messages and act on them');
    const big = inboxAdvice(11, 10, 'a1', 't1');
    expect(big).toContain(`subagent_type "${INBOX_DIGEST_AGENT_TYPE}"`);
    expect(big).toContain('current task #t1 (plus branch and key paths)');
    expect(big).not.toContain('a1');
  });

  it('never suggests the digest agent without a current task (AWM-559)', () => {
    expect(inboxAdvice(500, 10, 'a1', null)).toBe('Call read_messages and act on them');
    expect(inboxAdvice(500, 10, 'a1', '', 'direct')).toBe('Call read_messages with kind "direct" and act on them');
  });

  it('names the read_messages kind filter in the plain advice only', () => {
    expect(inboxAdvice(2, 10, 'a1', 't1', 'direct')).toBe('Call read_messages with kind "direct" and act on them');
    expect(inboxAdvice(11, 10, 'a1', 't1', 'direct')).toContain(`subagent_type "${INBOX_DIGEST_AGENT_TYPE}"`);
  });
});

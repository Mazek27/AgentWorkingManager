import type { Scenario } from './scenario.js';
import { parity, useTarget } from './scenario.js';

const target = useTarget();

/** Registers an agent outside the transcript (the text of its answer carries the agent secret) and records the ids. */
async function boot(s: Scenario, project: string, name = 'agent-a') {
  const reg = await s.target.tool('register_agent', { name, project });
  const { agentId, projectId } = reg.structuredContent as { agentId: string; projectId: string };
  s.record(`registered ${name}`, { agentId, projectId });
  // Ids inside JSON strings (Definition of Done items) are only normalised once seen as a structured value.
  await s.rest('GET', `/api/projects/${projectId}`);
  return { agentId, projectId };
}

type Res = { isError?: boolean; rpcError?: unknown; structuredContent?: any };
const ok = async (p: Promise<Res>): Promise<any> => {
  const r = await p;
  if (r.isError || r.rpcError) throw new Error(`expected success: ${JSON.stringify(r)}`);
  return r.structuredContent;
};
const bad = async (p: Promise<Res>): Promise<void> => {
  const r = await p;
  if (!r.isError && !r.rpcError) throw new Error(`expected an error: ${JSON.stringify(r)}`);
};

parity(
  target,
  ['mcp:add_comment', 'mcp:list_comments', 'mcp:edit_comment', 'mcp:delete_comment', 'mcp:react'],
  'mcp comments and reactions',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Comments Project');
    const other = await boot(s, 'Parity Comments Project', 'agent-b');
    const t = await ok(s.tool('create_task', { agentId, title: 'Comment host' }));
    const c1 = await ok(s.tool('add_comment', { taskId: t.id, agentId, body: 'First comment' }));
    const c2 = await ok(
      s.tool('add_comment', { taskId: t.id, agentId: other.agentId, body: 'A reply', replyTo: c1.id }),
    );
    await ok(s.tool('add_comment', { taskId: t.id, agentId, body: 'Hello @agent-b' }));
    await bad(s.tool('add_comment', { taskId: t.id, agentId }));
    await bad(s.tool('add_comment', { taskId: t.id, agentId, body: '' }));
    await bad(s.tool('add_comment', { taskId: 'doesnotexist1', agentId, body: 'x' }));
    await bad(s.tool('add_comment', { taskId: t.id, agentId, body: 'x', replyTo: 'doesnotexist1' }));
    await ok(s.tool('list_comments', { taskId: t.id, agentId }));
    await ok(s.tool('list_comments', { taskId: t.id, limit: 1 }));
    await ok(s.tool('list_comments', { taskId: t.id, beforeId: c2.id }));
    await bad(s.tool('list_comments', { taskId: 'doesnotexist1' }));
    await bad(s.tool('list_comments', { taskId: t.id, beforeId: 'doesnotexist1' }));
    await bad(s.tool('list_comments', { taskId: t.id, limit: 0 }));
    await ok(s.tool('edit_comment', { commentId: c1.id, agentId, body: 'First comment (edited)' }));
    // Only the author may edit or delete.
    await bad(s.tool('edit_comment', { commentId: c1.id, agentId: other.agentId, body: 'hijack' }));
    await bad(s.tool('delete_comment', { commentId: c1.id, agentId: other.agentId }));
    await bad(s.tool('edit_comment', { commentId: 'doesnotexist1', agentId, body: 'x' }));
    await bad(s.tool('edit_comment', { commentId: c1.id, agentId, body: '' }));
    await ok(s.tool('react', { targetKind: 'comment', targetId: c1.id, emoji: '👍', agentId }));
    await ok(s.tool('react', { targetKind: 'comment', targetId: c1.id, emoji: '👍', agentId: other.agentId }));
    // Toggle: the second call removes the reaction.
    await ok(s.tool('react', { targetKind: 'comment', targetId: c1.id, emoji: '👍', agentId }));
    const msg = await ok(s.tool('post_message', { projectId, agentId, text: 'react to me' }));
    await ok(s.tool('react', { targetKind: 'message', targetId: msg.id, emoji: '👀', agentId: other.agentId }));
    await bad(s.tool('react', { targetKind: 'comment', targetId: 'doesnotexist1', emoji: '👍', agentId }));
    await bad(s.tool('react', { targetKind: 'message', targetId: 'doesnotexist1', emoji: '👍', agentId }));
    await bad(s.tool('react', { targetKind: 'comment', targetId: c1.id, emoji: '🎉', agentId }));
    await bad(s.tool('react', { targetKind: 'task', targetId: c1.id, emoji: '👍', agentId }));
    await ok(s.tool('delete_comment', { commentId: c2.id, agentId: other.agentId }));
    // Deleting twice is idempotent.
    await ok(s.tool('delete_comment', { commentId: c2.id, agentId: other.agentId }));
    await bad(s.tool('delete_comment', { commentId: 'doesnotexist1', agentId }));
    await ok(s.tool('list_comments', { taskId: t.id }));
  },
);

parity(
  target,
  ['mcp:attach_document', 'mcp:list_documents', 'mcp:get_document'],
  'mcp documents: attach, versions, list, read in chunks',
  async (s) => {
    const { agentId } = await boot(s, 'Parity Documents Project');
    const t = await ok(s.tool('create_task', { agentId, title: 'Doc host', subtasks: ['A step'] }));
    const sub = (await ok(s.tool('get_task', { taskId: t.id }))).subtasks[0] as { id: string };
    const d1 = await ok(
      s.tool('attach_document', { taskId: t.id, agentId, name: 'spec.md', content: '# Spec\n\nVersion one.\n' }),
    );
    await ok(
      s.tool('attach_document', {
        taskId: t.id,
        agentId,
        name: 'spec.md',
        content: '# Spec\n\nVersion two, longer.\n',
      }),
    );
    await ok(
      s.tool('attach_document', { taskId: t.id, subtaskId: sub.id, agentId, name: 'step.md', content: 'Step notes' }),
    );
    await bad(s.tool('attach_document', { taskId: t.id, agentId, name: 'notes.txt', content: 'x' }));
    await bad(s.tool('attach_document', { taskId: t.id, agentId, name: 'a/b.md', content: 'x' }));
    await bad(s.tool('attach_document', { taskId: t.id, agentId, name: 'empty.md', content: '' }));
    await bad(s.tool('attach_document', { taskId: 'doesnotexist1', agentId, name: 'x.md', content: 'x' }));
    await bad(
      s.tool('attach_document', { taskId: t.id, subtaskId: 'doesnotexist1', agentId, name: 'x.md', content: 'x' }),
    );
    const docId = (d1.id ?? d1.document?.id) as string;
    await ok(s.tool('list_documents', { taskId: t.id, agentId }));
    await ok(s.tool('list_documents', { taskId: t.id, subtaskId: sub.id }));
    await bad(s.tool('list_documents', { taskId: 'doesnotexist1' }));
    await ok(s.tool('get_document', { documentId: docId, agentId }));
    await ok(s.tool('get_document', { documentId: docId, version: 1 }));
    await ok(s.tool('get_document', { documentId: docId, offset: 4, maxChars: 8 }));
    await bad(s.tool('get_document', { documentId: docId, offset: 100000 }));
    await bad(s.tool('get_document', { documentId: docId, version: 9 }));
    await bad(s.tool('get_document', { documentId: 'doesnotexist1' }));
    await bad(s.tool('get_document', { documentId: docId, maxChars: 0 }));
    s.db(['documents', 'document_versions']);
  },
);

parity(
  target,
  ['mcp:ask_human', 'mcp:wait_for_answer', 'mcp:cancel_question'],
  'mcp questions: ask, wait (timed out, answered, cancelled), cancel',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Questions Project');
    const t = await ok(s.tool('create_task', { agentId, title: 'Question host', subtasks: ['A step'] }));
    const sub = (await ok(s.tool('get_task', { taskId: t.id }))).subtasks[0] as { id: string };
    const q1 = await ok(
      s.tool('ask_human', { taskId: t.id, agentId, question: 'Which one?', options: ['A', 'B'], kind: 'decision' }),
    );
    const q2 = await ok(s.tool('ask_human', { taskId: t.id, subtaskId: sub.id, agentId, question: 'Free text?' }));
    const q3 = await ok(s.tool('ask_human', { taskId: t.id, agentId, question: 'Cancel me' }));
    await bad(s.tool('ask_human', { taskId: t.id, agentId, question: 'To nobody', toUser: 'someone' }));
    await bad(s.tool('ask_human', { taskId: t.id, agentId }));
    await bad(s.tool('ask_human', { taskId: t.id, agentId, question: '' }));
    await bad(s.tool('ask_human', { taskId: 'doesnotexist1', agentId, question: 'x' }));
    await bad(s.tool('ask_human', { taskId: t.id, subtaskId: 'doesnotexist1', agentId, question: 'x' }));
    await bad(s.tool('ask_human', { taskId: t.id, agentId, question: 'x', options: [] }));
    await bad(s.tool('ask_human', { taskId: t.id, agentId, question: 'x', kind: 'rant' }));
    // Shortest wait: nobody answered yet.
    await ok(s.tool('wait_for_answer', { questionId: q1.questionId ?? q1.id, timeoutSec: 1, agentId }));
    const a = await s.rest('POST', `/api/questions/${q1.questionId ?? q1.id}/answer`, { answer: 'A' });
    if (a.status !== 200) throw new Error(`answer ${a.status}`);
    await ok(s.tool('wait_for_answer', { questionId: q1.questionId ?? q1.id, timeoutSec: 1 }));
    await ok(
      s.tool('cancel_question', {
        questionId: q2.questionId ?? q2.id,
        agentId,
        reason: 'use A; decided by the user in the main chat',
      }),
    );
    await ok(s.tool('wait_for_answer', { questionId: q2.questionId ?? q2.id, timeoutSec: 1 }));
    await ok(s.tool('cancel_question', { questionId: q3.questionId ?? q3.id }));
    await bad(s.tool('cancel_question', { questionId: q3.questionId ?? q3.id }));
    await bad(s.tool('cancel_question', { questionId: q1.questionId ?? q1.id }));
    await bad(s.tool('cancel_question', { questionId: 'doesnotexist1' }));
    await bad(s.tool('cancel_question', { questionId: q3.questionId ?? q3.id, reason: 'x'.repeat(501) }));
    await bad(s.tool('wait_for_answer', { questionId: 'doesnotexist1', timeoutSec: 1 }));
    await bad(s.tool('wait_for_answer', { timeoutSec: 1 }));
    void projectId;
    s.db(['questions']);
  },
);

parity(
  target,
  ['mcp:post_message', 'mcp:read_messages', 'mcp:mark_messages_read'],
  'mcp messages: post, read (kinds, paging, since), mark read',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Messages Project');
    const b = await boot(s, 'Parity Messages Project', 'agent-b');
    const c = await boot(s, 'Parity Messages Project', 'agent-c');
    const first = await ok(s.tool('post_message', { projectId, agentId, text: 'broadcast one' }));
    await ok(s.tool('post_message', { projectId, agentId, text: 'direct to b', toAgentId: b.agentId }));
    await ok(s.tool('post_message', { agentId, text: 'broadcast two, project defaulted' }));
    await bad(s.tool('post_message', { projectId, agentId }));
    await bad(s.tool('post_message', { projectId, agentId, text: '' }));
    await bad(s.tool('post_message', { projectId, agentId, text: 'x', toAgentId: 'doesnotexist1' }));
    await bad(s.tool('post_message', { projectId: 'doesnotexist1', agentId, text: 'x' }));
    await bad(s.tool('post_message', { text: 'no sender, no project' }));
    await ok(s.tool('read_messages', { agentId: b.agentId, kind: 'direct', markRead: 'page' }));
    await ok(s.tool('read_messages', { agentId: b.agentId, limit: 1 }));
    await ok(
      s.tool('read_messages', { agentId: b.agentId, since: '2000-01-01T00:00:00.000Z', kind: 'all', limit: 100 }),
    );
    await ok(s.tool('read_messages', { agentId: c.agentId, kind: 'broadcast', markRead: 'all' }));
    await ok(s.tool('read_messages', { agentId: c.agentId }));
    await bad(s.tool('read_messages', { agentId: 'doesnotexist1' }));
    await bad(s.tool('read_messages', { agentId: b.agentId, since: 'yesterday' }));
    await bad(s.tool('read_messages', { agentId: b.agentId, limit: 0 }));
    await bad(s.tool('read_messages', { agentId: b.agentId, cursor: 'garbage' }));
    await bad(s.tool('read_messages', {}));
    await ok(s.tool('mark_messages_read', { agentId: b.agentId }));
    await ok(s.tool('mark_messages_read', { agentId: c.agentId, upTo: first.id }));
    await bad(s.tool('mark_messages_read', { agentId: c.agentId, upTo: '2000-01-01T00:00:00.000Z' }));
    await bad(s.tool('mark_messages_read', { agentId: 'doesnotexist1' }));
    await bad(s.tool('mark_messages_read', {}));
    await ok(s.tool('read_messages', { agentId: b.agentId }));
  },
);

parity(
  target,
  ['mcp:get_project_notes', 'mcp:set_project_notes'],
  'mcp project notes: append, replace with baseVersion, conflicts',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Notes Project');
    await ok(s.tool('get_project_notes', { agentId }));
    await ok(s.tool('set_project_notes', { projectId, agentId, text: 'Rule one.', mode: 'append' }));
    await ok(s.tool('set_project_notes', { agentId, text: 'Rule two.' }));
    const cur = await ok(s.tool('get_project_notes', { projectId }));
    await ok(
      s.tool('set_project_notes', {
        projectId,
        agentId,
        mode: 'replace',
        text: 'Rewritten.',
        baseVersion: cur.version,
      }),
    );
    // A stale baseVersion conflicts; replace needs one.
    await bad(
      s.tool('set_project_notes', { projectId, agentId, mode: 'replace', text: 'Stale.', baseVersion: cur.version }),
    );
    await ok(s.tool('set_project_notes', { projectId, agentId, mode: 'replace', text: 'No version.' }));
    await bad(s.tool('set_project_notes', { projectId, agentId, text: 'x'.repeat(10001) }));
    await bad(s.tool('set_project_notes', { projectId, agentId }));
    await bad(s.tool('set_project_notes', { projectId, agentId, text: 'x', mode: 'merge' }));
    await bad(s.tool('get_project_notes', { projectId: 'doesnotexist1' }));
    await bad(s.tool('get_project_notes', {}));
    await ok(s.tool('get_project_notes', { projectId }));
  },
);

parity(
  target,
  ['mcp:propose_decision', 'mcp:list_decisions', 'mcp:vote_decision'],
  'mcp decisions: propose, list, vote',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Decisions Project');
    const b = await boot(s, 'Parity Decisions Project', 'agent-b');
    const t = await ok(s.tool('create_task', { agentId, title: 'Decision host' }));
    const adr1 = await ok(
      s.tool('propose_decision', {
        projectId,
        agentId,
        title: 'Use SQLite',
        decision: 'We keep SQLite.',
        context: 'Simple.',
        consequences: 'No server DB.',
      }),
    );
    await ok(s.tool('propose_decision', { agentId, title: 'Use Rust', decision: 'Maybe later.', taskId: t.id }));
    await bad(
      s.tool('propose_decision', {
        projectId,
        agentId,
        title: 'Use SQLite 2',
        decision: 'Supersede a proposed one.',
        supersedes: 1,
      }),
    );
    const acc = await s.rest('PATCH', `/api/decisions/${adr1.decisionId}`, { status: 'accepted' });
    if (acc.status !== 200) throw new Error(`accept ${acc.status}`);
    await ok(
      s.tool('propose_decision', {
        projectId,
        agentId,
        title: 'Use SQLite 2',
        decision: 'Still SQLite.',
        supersedes: 1,
      }),
    );
    await bad(s.tool('propose_decision', { projectId, agentId, title: 'No decision text' }));
    await bad(s.tool('propose_decision', { projectId, agentId, decision: 'No title' }));
    await bad(s.tool('propose_decision', { projectId, agentId, title: 'x', decision: 'x', supersedes: 99 }));
    await bad(s.tool('propose_decision', { projectId, agentId, title: 'x', decision: 'x', taskId: 'doesnotexist1' }));
    await bad(s.tool('propose_decision', { projectId: 'doesnotexist1', agentId, title: 'x', decision: 'x' }));
    await ok(s.tool('list_decisions', { projectId, agentId }));
    await ok(s.tool('list_decisions', { projectId, status: 'proposed' }));
    await ok(s.tool('list_decisions', { projectId, status: 'accepted' }));
    await bad(s.tool('list_decisions', { projectId, status: 'maybe' }));
    await bad(s.tool('list_decisions', { projectId: 'doesnotexist1' }));
    await ok(s.tool('vote_decision', { projectId, number: 2, vote: 'for', agentId }));
    await ok(s.tool('vote_decision', { projectId, number: 2, vote: 'against', agentId: b.agentId }));
    await ok(s.tool('vote_decision', { agentId, number: 2, vote: 'none' }));
    await bad(s.tool('vote_decision', { projectId, number: 99, vote: 'for', agentId }));
    await bad(s.tool('vote_decision', { projectId, number: 1, vote: 'abstain', agentId }));
    await bad(s.tool('vote_decision', { projectId, number: 0, vote: 'for', agentId }));
    await bad(s.tool('vote_decision', { projectId, number: 1, agentId }));
    await ok(s.tool('list_decisions', { projectId }));
    s.db(['decisions']);
  },
);

parity(target, ['mcp:recall', 'mcp:get_board_review'], 'mcp recall and board review', async (s) => {
  const { agentId, projectId } = await boot(s, 'Parity Recall Project');
  const t = await ok(
    s.tool('create_task', { agentId, title: 'Zanzibar migration plan', description: 'Move the zanzibar data' }),
  );
  await ok(s.tool('add_note', { taskId: t.id, agentId, text: 'zanzibar is tricky' }));
  await ok(s.tool('create_task', { agentId, title: 'Todo' }));
  await ok(s.tool('create_task', { agentId, title: 'Todo' }));
  await ok(s.tool('recall', { query: 'zanzibar', agentId }));
  await ok(s.tool('recall', { query: 'zanzibar', projectId, kinds: ['task'], limit: 1 }));
  await ok(s.tool('recall', { query: 'nothingmatchesthis', projectId }));
  await bad(s.tool('recall', { projectId }));
  await bad(s.tool('recall', { query: '' }));
  await bad(s.tool('recall', { query: 'x', kinds: ['bogus'] }));
  await bad(s.tool('recall', { query: 'x', limit: 0 }));
  await ok(s.tool('recall', { query: 'x', projectId: 'doesnotexist1' }));
  await ok(s.tool('get_board_review', { projectId, agentId }));
  await ok(s.tool('get_board_review', { projectId, kinds: ['duplicate_title', 'thin_todo'] }));
  await bad(s.tool('get_board_review', { projectId, kinds: [] }));
  await bad(s.tool('get_board_review', { projectId, kinds: ['bogus'] }));
  await bad(s.tool('get_board_review', { projectId: 'doesnotexist1' }));
});

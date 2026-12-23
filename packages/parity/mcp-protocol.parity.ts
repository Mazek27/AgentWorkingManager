import { parity, useTarget } from './scenario.js';

const target = useTarget();

const INIT = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'parity', version: '1' } };

parity(target, ['mcp:initialize'], 'mcp initialize: serverInfo, capabilities, instructions', async (s) => {
  const r = await s.mcp('initialize', INIT);
  if (!r.result?.instructions) throw new Error('no instructions');
});

parity(target, ['mcp:initialize'], 'mcp initialize: an older protocol version is negotiated', async (s) => {
  await s.mcp('initialize', { ...INIT, protocolVersion: '2024-11-05' });
  await s.mcp('initialize', { ...INIT, protocolVersion: '1999-01-01' });
});

parity(target, ['mcp:tools/list'], 'mcp-tools-list', async (s) => {
  const r = await s.mcp('tools/list');
  const n = r.result?.tools?.length;
  if (n !== 74) throw new Error(`expected 74 tools, got ${n}`);
});

parity(target, ['mcp:resources'], 'mcp resources: list on an empty board, read the guide', async (s) => {
  await s.mcp('resources/list');
  await s.mcp('resources/templates/list');
  const r = await s.mcp('resources/read', { uri: 'awm://guide' });
  if (!r.result?.contents?.[0]?.text) throw new Error('no guide text');
});

parity(
  target,
  ['mcp:resources', 'mcp:register_agent', 'mcp:create_task'],
  'mcp resources: project and task',
  async (s) => {
    const reg = await s.target.tool('register_agent', { name: 'res-agent', project: 'Parity Res Project' });
    const agentId = reg.structuredContent.agentId as string;
    const projectId = reg.structuredContent.projectId as string;
    s.record('registered', { agentId, projectId });
    // view full: the result teaches the normaliser the activity ids the resource reads show.
    const t = await s.tool('create_task', {
      agentId,
      title: 'Resource task',
      description: 'for resources',
      view: 'full',
    });
    const taskId = t.structuredContent.id as string;
    // Resource reads carry no structuredContent: learn the Definition-of-Done ids through REST first.
    await s.rest('GET', `/api/projects/${projectId}`);
    await s.mcp('resources/list');
    await s.mcp('resources/read', { uri: `awm://project/${projectId}/tasks` });
    await s.mcp('resources/read', { uri: `awm://task/${taskId}` });
    // Errors: unknown task / project, a URI that matches nothing, an empty variable.
    await s.mcp('resources/read', { uri: 'awm://task/doesnotexist1' });
    await s.mcp('resources/read', { uri: 'awm://project/doesnotexist1/tasks' });
    await s.mcp('resources/read', { uri: 'awm://nope' });
    await s.mcp('resources/read', { uri: 'awm://task/' });
    await s.mcp('resources/read', {});
  },
);

parity(target, ['mcp:prompts'], 'mcp prompts are not exposed', async (s) => {
  await s.mcp('prompts/list');
  await s.mcp('prompts/get', { name: 'x' });
});

parity(target, ['mcp:transport'], 'mcp transport: GET and DELETE answer 405', async (s) => {
  await s.rest('GET', '/mcp');
  await s.rest('DELETE', '/mcp');
  await s.rest('PUT', '/mcp', {});
});

parity(target, ['mcp:transport'], 'mcp transport: bad JSON-RPC requests', async (s) => {
  await s.mcp('does/not/exist');
  await s.mcp('tools/call', {});
  await s.mcp('tools/call', { name: 7 });
  await s.mcp('resources/read', { uri: 5 });
  // ping is answered by the SDK.
  await s.mcp('ping');
  // Raw bodies the harness helper cannot send.
  const raw = async (label: string, body: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${s.target.baseURL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${s.target.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body,
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* keep text */
    }
    s.record(label, { status: res.status, body: parsed });
  };
  await raw('not json', '{nope');
  await raw('not a jsonrpc message', '{"hello":1}');
  await raw('wrong jsonrpc version', '{"jsonrpc":"1.0","id":1,"method":"tools/list"}');
  await raw('notification gets no body', '{"jsonrpc":"2.0","method":"notifications/initialized"}');
  await raw('missing accept header', '{"jsonrpc":"2.0","id":1,"method":"ping"}', { accept: 'application/json' });
  await raw('wrong content type', '{"jsonrpc":"2.0","id":1,"method":"ping"}', { 'content-type': 'text/plain' });
});

parity(target, ['mcp:transport'], 'mcp transport: unauthorised request', async (s) => {
  const res = await fetch(`${s.target.baseURL}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  s.record('no token', { status: res.status, body: await res.text() });
});

parity(
  target,
  ['mcp:tools/call', 'mcp:get_task', 'mcp:list_projects'],
  'mcp tools/call: unknown tool, invalid and missing arguments',
  async (s) => {
    await s.mcp('tools/call', { name: 'no_such_tool', arguments: {} });
    await s.mcp('tools/call', { name: 'get_task' });
    await s.mcp('tools/call', { name: 'get_task', arguments: {} });
    await s.mcp('tools/call', { name: 'get_task', arguments: { taskId: 5 } });
    await s.mcp('tools/call', { name: 'get_task', arguments: { taskId: 'doesnotexist1' } });
    await s.mcp('tools/call', { name: 'get_task', arguments: { taskId: 'x', view: 'bogus' } });
    // Unknown arguments are tolerated (or not): pinned either way.
    await s.mcp('tools/call', { name: 'list_projects', arguments: { surprise: true } });
    await s.mcp('tools/call', { name: 'list_projects', arguments: 'nope' });
    await s.mcp('tools/call', { name: 'create_task', arguments: { title: 'no project and no agent' } });
    await s.mcp('tools/call', { name: 'create_task', arguments: { agentId: 'unknownagent1', title: 't' } });
  },
);

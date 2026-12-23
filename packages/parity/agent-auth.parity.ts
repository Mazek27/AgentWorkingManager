import { parity, useTarget } from './scenario.js';

// AWM_AGENT_AUTH=on reaches the verifier: a request acting as an agent needs that agent's own credential.
const target = useTarget({ AWM_AGENT_AUTH: 'on' });
const AGENT = 'x-awm-agent-id';

parity(
  target,
  ['POST /api/agents/:id/heartbeat'],
  'agent auth on refuses a missing, wrong or foreign credential',
  async (s) => {
    await s.rest('POST', '/api/projects', { name: 'aa-project' });
    const reg = async (name: string) =>
      (await s.rest('POST', '/api/agents/register', { name, project: 'aa-project', protocolVersion: 57 })).body as {
        agentId: string;
        agentCredential: string;
      };
    const a = await reg('aa-agent-one');
    const b = await reg('aa-agent-two');
    const beat = (id: string, headers: Record<string, string>) =>
      s.rest('POST', `/api/agents/${id}/heartbeat`, undefined, { headers });
    await beat(a.agentId, { [AGENT]: a.agentId }); // no secret: 403
    await beat(a.agentId, { [AGENT]: `${a.agentId}.wrongsecret` }); // wrong secret: 403
    await beat(a.agentId, { [AGENT]: b.agentCredential }); // another agent's credential: 403
    await beat(a.agentId, { [AGENT]: a.agentCredential }); // own credential: 200
    const metrics = await fetch(`${s.target.baseURL}/metrics`, {
      headers: { authorization: `Bearer ${s.target.token}` },
    });
    const text = await metrics.text();
    const total = (o: string) =>
      text.match(new RegExp(`awm_agent_auth_total\\{[^}]*outcome="${o}"[^}]*\\} (\\d+)`))?.[1];
    s.record('agent auth counters', {
      status: metrics.status,
      ok: total('ok'),
      missing: total('missing'),
      mismatch: total('mismatch'),
    });
  },
);

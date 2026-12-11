import { ProjectSchema } from '@awm/shared';
import { parity, useTarget } from './scenario.js';

const target = useTarget();

parity(target, ['GET /api/health'], 'health answers ok', async (s) => {
  const r = await s.rest('GET', '/api/health');
  if (r.status !== 200) throw new Error(`health ${r.status}`);
});

parity(target, ['POST /api/projects', 'GET /api/projects'], 'create and list a project', async (s) => {
  const created = await s.rest('POST', '/api/projects', { name: 'Parity One' }, { schema: ProjectSchema });
  const id = (created.body as { id: string }).id;
  await s.rest('GET', `/api/projects/${id}`, undefined, { schema: ProjectSchema });
  s.db(['projects']);
});

import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices } from '../services/index.js';

describe('app metrics', () => {
  it('records HTTP durations by route pattern and exposes process gauges', async () => {
    const { sqlite, db } = openDb(':memory:');
    const bus = new EventBus();
    const services = createServices(db, bus);
    const app = createApp({ services, bus, mcp: createMcpHandler(services), port: 4000, staticDir: '/nonexistent-awm-static-dir' });
    const get = (p: string) => app.request(p, { headers: { host: 'localhost:4000' } });
    await get('/api/tasks/someRawId123');
    await get('/api/tasks/otherRawId456');
    await get('/api/nope');
    await get('/api/health');
    const out = app.metrics.render();
    expect(out).toContain('awm_http_request_duration_seconds_count{method="GET",route="/api/tasks/:id",status="404"} 2');
    expect(out).toContain('route="/api/health"');
    expect(out).toContain('route="unmatched"');
    expect(out).not.toContain('someRawId123');
    expect(out).toContain('awm_websocket_clients 0');
    expect(out).toContain('awm_sqlite_db_bytes 0');
    expect(out).toMatch(/process_resident_memory_bytes \d+/);
    expect(out).toMatch(/awm_build_info\{version="[^"]+"\} 1/);
    sqlite.close();
  });
});

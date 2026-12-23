import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createProject, expect, login, startServer, test } from './fixtures';

// Its own server (not the shared worker one): other specs' activity would let the daily job add a report.
test('/tips shows the empty state, then a stored report with its item', async ({ page }) => {
  const server = await startServer();
  try {
    await login(page, server, '/tips');
    await expect(page.getByRole('heading', { name: 'Features tips' })).toBeVisible();
    await expect(page.getByText('No Features tips yet')).toBeVisible();

    const project = await createProject(server, 'Tips Project');
    // Reports are made by a daily job only (no REST write), so the row goes straight into the stopped server's database.
    const data = {
      windowStart: '2026-01-01T00:00:00.000Z',
      windowEnd: '2026-01-02T00:00:00.000Z',
      totals: { checks: 3, checkFailures: 1, flakyTests: 0, retros: 0, warnings: 0 },
      sections: [
        { id: 'checks', title: 'Failing checks', items: [{ label: 'pnpm lint', count: 1, projectId: project.id }] },
      ],
    };
    await server.stop();
    const db = new DatabaseSync(join(server.home, 'awm.db'));
    db.prepare(
      'INSERT INTO tips_reports (id, project_id, day, json, markdown, created_at, updated_at) VALUES (?, NULL, ?, ?, ?, ?, ?)',
    ).run('e2e-report', '2026-01-02', JSON.stringify(data), '', data.windowEnd, data.windowEnd);
    db.close();
    await server.restart();

    await page.reload();
    await expect(page.getByRole('heading', { name: '2026-01-02' })).toBeVisible();
    const section = page.getByRole('region', { name: 'Failing checks' });
    await expect(section).toContainText('pnpm lint');
    await expect(section.getByRole('link', { name: 'Tips Project' })).toBeVisible();
  } finally {
    await server.dispose();
  }
});

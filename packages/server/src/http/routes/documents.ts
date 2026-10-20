import { GetDocumentQuery } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseQuery } from '../validate.js';

/**
 * `Content-Disposition` of a document download: an ASCII-only `filename` (non-ASCII, `"` and `\` replaced by `_`;
 * header values must be Latin-1) plus the exact name as RFC 5987 `filename*`.
 */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function documentRoutes(s: Services) {
  const app = new Hono();

  /** The current version (or `?version=`); `?raw=1` answers the Markdown itself as a download. */
  app.get('/:id', (c) => {
    const { version, raw } = parseQuery(c, GetDocumentQuery);
    const doc = s.documents.get(c.req.param('id'), version);
    if (!raw) return c.json(doc);
    return c.body(doc.content, 200, {
      'content-type': 'text/markdown; charset=utf-8',
      'content-disposition': contentDisposition(doc.name),
    });
  });

  /** Versions newest first, the current one included. */
  app.get('/:id/versions', (c) => c.json(s.documents.versions(c.req.param('id'))));

  /** Hard delete with its versions; 404 when unknown or hidden (deleted task / trashed subtask). */
  app.delete('/:id', (c) => {
    s.documents.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  return app;
}

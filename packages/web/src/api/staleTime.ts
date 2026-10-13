/**
 * Query freshness (see docs/CONTRACT.md "Web keys"). Most queries are kept current by WebSocket events
 * (`api/invalidate.ts`; a reconnect invalidates everything), so a tab switch must not refetch them: the QueryClient
 * default is `LIVE_STALE_MS`. Data no event covers (search, previews, deliveries, users, invites, memberships)
 * opts back into `SHORT_STALE_MS`; metrics and timeline (derived, not invalidated by heartbeats) use `DERIVED_STALE_MS`.
 */
export const LIVE_STALE_MS = 5 * 60_000;
export const SHORT_STALE_MS = 5_000;
export const DERIVED_STALE_MS = 60_000;

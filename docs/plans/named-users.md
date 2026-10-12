# Named users (task FnauQyVqahHi)

Several named people instead of one shared API token. Agents are unchanged; users are the humans behind the UI (and
behind REST / MCP calls made with a user's token).

## Model

Migration `0034_users` (additive, expand-safe):

- `users`: `id`, `name` (unique, case-insensitive), `token_hash` (sha256 hex of the token, unique), `role`
  (`admin` | `member` | `viewer`), `is_bootstrap` (0/1), `created_at`, `last_seen_at`, `deactivated_at`.
- `activity.user_id`, `activity.user_name`: the human behind a row with `agent_id` null.
- `questions.to_user_id` (asked to one person; null = anyone), `questions.answered_by_user_id`.
- `messages.from_user_id` (a human sender; `from_name` = the user name).
- `note_entries.user_id`, `note_entries.user_name`.

Tokens are never stored, only their hash; a token is shown once (create / new login link). A new login link rotates
the token, so old cookies of that user stop working.

## Bootstrap: the existing token becomes the first admin

At start, when the server has a configured token (`--token`, `AWM_TOKEN`, `~/.awm/token`), it upserts the bootstrap
user (`is_bootstrap = 1`, name `admin` unless taken, role `admin`) with that token's hash. A changed token file just
updates the hash. Both blue/green colours run the same idempotent upsert.

## Auth

- Credential: `Authorization: Bearer <token>`, or the `awm_token` cookie on `/api/*` (unchanged).
- Guard: a credential matching an active user identifies that user (its `last_seen_at` is touched at most once a
  minute). Auth on (a server token): no valid credential -> 401 unless a loopback peer (unchanged exemption).
  Auth off: any request passes; a valid cookie still identifies the user, an invalid one is ignored.
- Roles of an identified user: `viewer` -> 403 on non-GET `/api/*` (except `/api/auth`) and on `/mcp`; user
  management (`/api/users`) needs `admin`. An anonymous request that passed the guard (auth off, loopback exemption)
  is the local owner: full access, user management included.
- The request's user is kept in an AsyncLocalStorage (`services/request-user.ts`), so the services attribute human
  writes (activity, notes, messages, answers) without threading it through every call.
- `POST /api/auth {token}` accepts the server token or any active user token (404 only when there is neither a token
  nor a user). `DELETE /api/auth` clears the cookie. `GET /api/auth/me` -> `{user, authRequired}`.

## Questions, messages, notes

- `ask_human` / `POST /api/tasks/:id/questions` take `toUser` (a user name, case-insensitive; unknown or deactivated
  -> 404 listing the valid names). Question JSON: `toUserId`, `toUserName`, `answeredByUserId`, `answeredByUserName`.
- `register_agent` returns `users` (active user names) so agents know whom to address.
- Messages from a human: `fromAgentId` null, `fromUserId` set, `fromName` = the user name (null for an anonymous UI).
- Note entries and activity of a human carry `userId` / `userName`.

## UI

- Global **Users** page (sidebar): list (name, role, last seen, status), add user (shows the login link once), new
  login link, change role, deactivate / reactivate. Admin (or anonymous owner) only; others see a read-only list.
- Inbox: an "All / For me" filter (for me = addressed to me or to anyone).
- Sidebar footer: the signed-in user's name + Sign out.
- Question cards show "to <name>"; notes, messages and activity show the user name instead of "human".

## CLI

`awm user add <name> [--role member]`, `awm user list`, `awm user link <name>`, `awm user deactivate <name>`: read
the database directly (like `awm purge`); `add` / `link` print the token and the `/#token=` login path.

## Protocol

v28 / plugin 0.36.0: `ask_human` takes `toUser`; `register_agent` lists `users`; message `fromName` of a human is
their user name (fromAgentId null = a human).

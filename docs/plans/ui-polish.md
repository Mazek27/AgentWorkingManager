# Plan: ui-polish

One plan, three independent sub-parts. Each can ship alone, in this order: **A. Dark mode**, **B. Keyboard shortcuts**, **C. PWA manifest**. All web-only, no API/MCP/DB change.

Feature (catalog, verbatim): **ui-polish** - Dark mode (system + manual), keyboard shortcuts (j/k navigation, `n` new task, `/` search), PWA manifest for viewing from a phone on the LAN. Can be split into three plans.

## 1. Problem

- **A** Components already carry `dark:` classes (58 uses across `packages/web/src`; `lib/ui.ts`, `Layout.tsx`, `Modal.tsx`), but Tailwind v4 defaults `dark:` to `prefers-color-scheme`, so the user cannot override the OS setting. `index.html` has no `color-scheme` meta, so native controls and scrollbars stay light in a dark UI. Some text has no dark variant (e.g. `text-red-600` error lines in `ProjectPage.tsx`, `ProjectsPage.tsx`, `TaskPage.tsx`).
- **B** The UI is mouse-only: `ProjectPage.tsx` has the "New task" button and a task list of `TaskCard` links, but no keyboard path to any of it. There is no search/filter input to focus at all (only the status tabs).
- **C** `packages/web/index.html` has no manifest, icons, or `theme-color`; "Add to home screen" on a phone produces a generic bookmark with no name or icon. Opening the board from a phone is also blocked by `hostGuard` in `packages/server/src/http/csrf.ts` when the server is bound to `0.0.0.0` (the LAN IP is not in the allowlist) and nothing documents this.

## 2. Scope

| | In | Out (non-goals) |
|---|---|---|
| A | 3-state theme (`system` / `light` / `dark`), toggle in header, persisted in `localStorage`, no-flash init, `color-scheme`, dark audit of all components | per-project themes, custom palettes, server-stored preference |
| B | `j`/`k`/Enter navigation of task list, `n` new (task on project page, project on projects page), `/` focus a minimal client-side title filter, `?` cheat-sheet, `Esc` blurs filter | vim-style multi-key chords, customizable bindings, shortcuts for status changes, URL-synced filters (owned by catalog item `filters-search`), global command palette |
| C | `manifest.webmanifest`, PNG icons (192, 512, maskable, apple-touch-icon), `<link>`/meta tags in `index.html`, README note on LAN access | service worker, offline mode, push, install prompt UI, HTTPS/cert setup, auth (catalog `auth-token`), server `Host` allowlist changes |

## 3. Data model

None. No Drizzle, zod, or migration change. Client-only state:

| Key (`localStorage`) | Values | Default |
|---|---|---|
| `awm.theme` | `'system' \| 'light' \| 'dark'` | absent = `system` |

All reads/writes wrapped in try/catch (private mode, blocked storage). No `shared` change.

## 4. Services

No change. No activity types, no bus events, no transactions.

## 5. MCP tools

None changed. **CLAUDE.md agent-protocol block (`claude-md-block.ts`): no change.**

## 6. REST & SSE

No new endpoints, no new `ServerEvent` types, no invalidation-mapping change, **`docs/CONTRACT.md` unchanged**.

Static-serving facts the implementation must respect (`packages/server/src/app.ts` L84-93):

| Fact | Consequence |
|---|---|
| `serveStatic` serves `web/dist`, then SPA fallback returns `index.html` for any unknown GET | A missing icon/manifest path silently returns HTML with 200. Manifest must really exist in `dist` (Vite copies `packages/web/public/**` verbatim). |
| `hostGuard` allowlist = localhost, 127.0.0.1, [::1], plus the bind host only if it is a specific address | `--host 192.168.x.y` works from the phone; `--host 0.0.0.0` returns 403 "Forbidden host" for the LAN IP. Do not loosen (DNS-rebinding guard); document. |
| Browsers fetch the manifest without `Origin` issues (GET) | No CSRF impact. |
| No CSP header is set | Inline no-flash theme script in `index.html` is allowed. Revisit if CSP is added later. |

Web query invalidation: n/a.

## 7. Claude Code plugin

**No plugin impact.** No MCP tool, hook script, skill, `hooks.json`, `.mcp.json`, or version bump. (`plugin/` is untouched; no `/reload-plugins` needed.)

## 8. Web UI

### A. Dark mode

| Item | Detail |
|---|---|
| `src/index.css` | Add `@custom-variant dark (&:where(.dark, .dark *));` so `dark:` follows a `.dark` class on `<html>` instead of the media query. Add `:root { color-scheme: light } .dark { color-scheme: dark }`. |
| `index.html` | Inline script in `<head>` (before CSS paint): read `awm.theme`, resolve against `matchMedia('(prefers-color-scheme: dark)')`, set `document.documentElement.classList.toggle('dark', ...)`. Add `<meta name="color-scheme" content="light dark">`. |
| `src/lib/theme.ts` (new) | `type ThemePref`, `getStoredTheme()`, `applyTheme(pref)` (sets class + updates `meta[name=theme-color]`), `nextTheme(pref)` cycle `system -> light -> dark`. Single source of truth shared with the inline script's logic (keep the two in sync; comment). |
| `src/hooks/useTheme.ts` (new) | `useSyncExternalStore`-style hook: `{ pref, resolved, setPref }`; when `pref === 'system'`, subscribe to the `matchMedia` change event. |
| `src/components/ThemeToggle.tsx` (new) | Header button next to `ConnectionIndicator` in `Layout.tsx`; cycles the 3 states; `aria-label="Theme: system"`, title shows current; text/glyph label (no icon library). |
| Audit | Add missing `dark:` variants: error text (`text-red-600` -> `dark:text-red-400` in the 3 pages), `StatusBadge`, `ProgressBar`, `ActivityTimeline`, `SubtaskRow`, `AgentChip`, `EmptyState`, `LiveDot`, links/hover states, `<dialog>` backdrop. Verify contrast (WCAG AA) of status badges in dark. Check the `lib/ui.ts` tokens once; most pages inherit them. |
| Body background | `Layout.tsx` root already has `dark:bg-zinc-950`; also set the same on `body` (via CSS) so overscroll/rubber-band area is not white. |

### B. Keyboard shortcuts

> **Removed 2026-10-12** (task `7mSBX79gGyKk`): the web UI no longer has keyboard shortcuts. `useHotkeys`, `lib/shortcuts.ts`, `ShortcutHelp`, `ShortcutsFooter`, `useListSelection`, the `v` `ViewPicker` and Ctrl+Enter save are gone; Esc on Graph / Timeline goes through `hooks/useEscapeKey.ts`. The text below records the original design.

| Key | Context | Action |
|---|---|---|
| `j` / `k` | project page task list | move selection down/up (wrap off); scrolls into view; selection = visual ring + `aria-current` on the `TaskCard` link |
| `Enter` / `o` | project page, a card selected | open the selected task (navigate to `/projects/:id/tasks/:id`) |
| `j` / `k` / `Enter` | projects page | same over `ProjectCard`s |
| `n` | project page | open "New task" modal; projects page: "New project" modal |
| `/` | project + projects page | focus the filter input (`preventDefault` so `/` is not typed) |
| `Esc` | filter focused | clear-if-empty-else-blur; modal Esc already native via `<dialog>` |
| `?` | anywhere | toggle a small cheat-sheet `<dialog>` (reuse `Modal`) |

| Component | Change |
|---|---|
| `src/hooks/useHotkeys.ts` (new) | One `keydown` listener on `window`. Ignore when: `event.defaultPrevented`, any modifier (ctrl/meta/alt), `event.target` is `input/textarea/select/[contenteditable]`, or a `<dialog open>` exists (except `Esc`/`?`-close). Handlers registered per page via `useHotkeys(map, deps)`; unmount removes them. |
| `src/hooks/useListSelection.ts` (new) | Holds `selectedIndex` over the *visible* items; clamps when the list shrinks (SSE updates, filter change); resets on filter change. Selection tracked by item id, not index, so live updates do not move it. |
| `TaskCard.tsx`, `ProjectCard` (in `ProjectsPage.tsx`) | Accept `selected?: boolean`; add `data-selected` and ring class (`ring-2 ring-blue-500`). Keep them `<Link>` so mouse/tab/Enter keep working. |
| Filter input | New small `<input id="list-filter" type="search" placeholder="Filter (/)">` above the task list (project page, next to status tabs) and above project grid. **Client-side case-insensitive title match, local state only, not in URL.** Combines with the existing status tab filter. |
| `Layout.tsx` | Footer/header hint: small "?" button opening the cheat-sheet (also helps touch/discoverability). |
| a11y | Selection does not move DOM focus (avoids stealing focus from live-updating lists); ring + `aria-current="true"`; cheat-sheet reachable by button. |

### C. PWA manifest

| Item | Detail |
|---|---|
| `packages/web/public/manifest.webmanifest` (new) | `name: "Agent Working Manager"`, `short_name: "AWM"`, `start_url: "/"`, `scope: "/"`, `display: "standalone"`, `background_color` + `theme_color` (match light header; dark variant not expressible, see Q5), icons 192, 512, 512 maskable. |
| `packages/web/public/icons/` (new) | `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png` (180), plus `icon.svg` source. Binary files committed; generated once, offline. |
| `index.html` | `<link rel="manifest" href="/manifest.webmanifest">`, `<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">`, `<link rel="icon" href="/icons/icon.svg" type="image/svg+xml">`, `<meta name="theme-color" content="#f8fafc">` (updated by `applyTheme`), `<meta name="apple-mobile-web-app-capable" content="yes">` + `apple-mobile-web-app-title`. |
| Server | No code change expected. Verify `serveStatic` returns `application/manifest+json` (or a JSON type) for `.webmanifest`; if it returns `application/octet-stream`/wrong type, name the file `manifest.json` instead (no server code). |
| README | New "View from your phone" paragraph under Security notes/CLI: run `awm serve --host <your-LAN-IP>` (not `0.0.0.0`, which the Host allowlist rejects), open `http://<LAN-IP>:4000`, "Add to Home Screen". State: no auth, trusted LAN only; plain HTTP means Chrome offers an "Add to Home screen" shortcut but not a full install, and there is no service worker/offline mode. |
| Responsive pass | The UI already uses `max-w-6xl`, `md:` grid; verify at 360-430 px: header, task cards, the `md:grid-cols-[1fr_20rem]` split collapses, modals (`w-[min(32rem,calc(100vw-2rem))]` ok), tap-target size of status tabs/buttons (>= 40 px), `viewport-fit`/safe-area padding not required. |

## 9. Status rules / edge cases

No status-rule change. Edge cases:

| Case | Handling |
|---|---|
| SSE update removes/reorders tasks while a card is selected | Selection tracked by id; if id disappears, clamp to nearest index; none selected on empty list. |
| Shortcut pressed while a modal is open / typing in note textarea / editing title | Ignored (target and open-dialog checks). `n` must not open a second modal. |
| Browser/OS shortcuts (`Ctrl+/`, `Cmd+J`) | Any modifier => ignored. |
| Non-US keyboard layouts | Use `event.key`, not `code`; `?` may need Shift (allow Shift only for `?`). |
| `localStorage` unavailable | Falls back to `system`; no throw. |
| OS theme changes while `pref=system` | Live update via `matchMedia` listener; no reload. |
| Flash of wrong theme on load | Inline script runs before first paint; React hook only reconciles. |
| Manifest 404 hidden by SPA fallback | Test asserts content-type is manifest/JSON, not `text/html`. |
| Agents / `agentId = null` / deletes | Not touched (UI only). |
| Hot reload in dev (Vite :5173) | `public/` is served by Vite; manifest works the same. |

## 10. Tests

No service or MCP tests (no server logic). `packages/web` has no test runner (`"test": "echo ..."`); adding one is Q4.

| Test | Where | Cases |
|---|---|---|
| Static manifest served | `packages/server/src/http/app.test.ts` (new `describe('static UI')`, uses a tmp `staticDir` with `index.html` + `manifest.webmanifest`) | `serves /manifest.webmanifest with a JSON/manifest content-type, not index.html`; `unknown path still falls back to index.html`; `Host: 192.168.1.5 -> 403 with default allowlist` (documents the LAN caveat). Optional: `bind host 192.168.1.5 allows Host 192.168.1.5:PORT` in a `csrf` test. |
| Pure helpers (only if Q4 = yes) | `packages/web/src/lib/*.test.ts` | `nextTheme cycles system->light->dark->system`; `resolveTheme(system, prefersDark)`; `shouldIgnoreKey ignores input/textarea/contenteditable/modifiers`; `useListSelection clamps after list shrink`. |

Manual UI checklist:

- [ ] A: OS dark + pref `system` -> dark; OS light -> light; toggle to `light` while OS dark stays light across reload (no flash); `dark` same; switching OS theme with `system` updates live.
- [ ] A: walk Projects, Project, Task pages, New task modal, empty/error/loading states, all 4 status badges, progress bar, activity timeline, in dark: no white surfaces, no unreadable text, native scrollbar/inputs dark.
- [ ] B: `j/k/Enter` on both list pages; `n` opens correct modal; `/` focuses filter without typing `/`; `Esc` blurs; `?` opens cheat-sheet; none fire while typing in title edit, note textarea, modal fields; selection survives an agent changing a task live (trigger via MCP/curl).
- [ ] B: filter + status tab combine; selection resets on filter change.
- [ ] C: `GET /manifest.webmanifest` in `pnpm serve` build returns JSON; Chrome DevTools > Application > Manifest shows no errors and all icons load.
- [ ] C: `awm serve --host <LAN-IP>`; phone on same Wi-Fi opens `http://<LAN-IP>:4000`, live dot is green (SSE works over LAN), Add to Home Screen shows name "AWM" and icon (Android Chrome + iOS Safari); with `--host 0.0.0.0` the 403 occurs as documented.
- [ ] C: 360 px viewport: no horizontal scroll on any page.
- [ ] `pnpm typecheck && pnpm test && pnpm build` green.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | **A** `index.css` custom variant + `color-scheme`; `index.html` meta + no-flash script; `lib/theme.ts`, `hooks/useTheme.ts` | S |
| 2 | **A** `ThemeToggle` in `Layout.tsx` header | S |
| 3 | **A** Dark audit: add missing `dark:` variants in pages/components, contrast check | M |
| 4 | **B** `hooks/useHotkeys.ts` (guards) + `components/ShortcutHelp` cheat-sheet (reuse `Modal`) + header "?" button | S |
| 5 | **B** `hooks/useListSelection.ts`; `selected` prop on `TaskCard` / `ProjectCard` | S |
| 6 | **B** Filter input on `ProjectPage` + `ProjectsPage`; wire `j/k/Enter/n//` | M |
| 7 | **C** Icons (SVG source + PNG exports) and `public/manifest.webmanifest` | S |
| 8 | **C** `index.html` links/meta; `theme-color` sync in `applyTheme` | S |
| 9 | **C** Server static test for manifest + Host-guard LAN case in `app.test.ts` | S |
| 10 | **C** Responsive pass at 360-430 px, fix overflow issues found | S-M |
| 11 | Docs: README ("View from your phone", shortcut list, theme); CONTRACT.md untouched (state so in PR) | S |

Each step is one commit; A/B/C can merge independently (A first because B's selection ring and C's `theme-color` use its tokens).

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| Q1 | `/` needs a target but the UI has no search. Add a minimal client-side title filter now, or drop `/` until `filters-search` lands? | Add the minimal local filter (not URL-synced); `filters-search` later replaces it. |
| Q2 | LAN access: document `--host <LAN-IP>` only, or also make `--host 0.0.0.0` work (e.g. accept private-range IP Hosts)? Latter weakens the DNS-rebinding guard. | Document only; no server change. |
| Q3 | Icons: who supplies the artwork? | Simple generated glyph (rounded square + checklist mark) as SVG, exported once to PNG; replaceable. |
| Q4 | Add vitest to `packages/web` for pure helpers (theme, key filtering, selection)? | No; manual checklist plus the server static test. Keep helpers pure so tests can be added later. |
| Q5 | `theme_color` / `background_color` in the manifest are single values; use light, or dark (zinc-950)? Meta `theme-color` is switched dynamically either way. | Light (`#f8fafc`) in manifest; the dynamic meta covers the in-browser case. |
| Q6 | Theme toggle UI: 3-state cycle button or a small dropdown? | Cycle button with text label (smallest). |
| Q7 | Extra keys beyond the catalog (`?` help, `Enter/o`, `Esc`)? | Included as listed; no others. |
| Q8 | Ship as one PR or three? Catalog says it can be split. | Three commits groups (A, B, C) in one PR; split if review is slow. |

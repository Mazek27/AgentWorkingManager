# Plan: markdown-notes

Feature (verbatim from catalog): **markdown-notes** — Render task/subtask notes and descriptions as Markdown (code blocks, lists, links) with a safe renderer; raw/edit toggle.

## 1. Problem

Task `notes`, `description` and subtask `notes` are free text that agents already write as Markdown (lists, fenced code, links), but the UI shows them as plain `whitespace-pre-wrap` text: `TaskPage.tsx` (description `<p>` ~L210, notes `<div>` ~L257), `SubtaskRow.tsx` (notes `<p>` ~L87), `ProjectPage.tsx` (project description `<p>` ~L142). Code fences, lists and links are unreadable, and the "edit" half of the catalog line has no UI at all today: `useUpdateTask` can PATCH `notes`/`description`, but no component calls it for those fields (only `title`, `status`).

## 2. Scope

| In | Out (non-goals) |
|---|---|
| Web-only `<Markdown>` component (GFM: lists, tables, task lists, strikethrough, fenced/inline code, links, blockquotes, headings) | Any server/DB/shared/MCP/REST/SSE change |
| Use it for: task description, task notes, subtask notes, project description | Syntax highlighting, math, mermaid, images, raw HTML |
| Safe by construction: no raw HTML, no `dangerouslySetInnerHTML`, link scheme allowlist, images not loaded | Rendering Markdown in `ActivityTimeline` (stays plain, truncated at 120 chars) |
| Rendered / Raw toggle per block, choice remembered (localStorage) | Changing the notes format (timestamp-prefixed paragraphs stay as is, see CONTRACT "Notes semantics") |
| Edit toggle for task description and task notes (replace via existing `PATCH /api/tasks/:id`) and subtask notes (existing `PATCH /api/subtasks/:id`) — see Q1 | Full CRUD/rich editor/WYSIWYG/live preview split (belongs to `ui-editing`), note history (`notes-history`) |
| Hand-written element styles via Tailwind classes (no typography plugin) | New Tailwind plugin, CSP header on server |

## 3. Data model

None. No Drizzle/migration/backfill. No `shared` changes: `notes` (max 20000), `description` (max 10000) stay `string | null`; content is stored verbatim as Markdown source. Existing rows render as Markdown with no migration (plain text is valid Markdown; see edge cases for single newlines).

## 4. Services

No changes. Edits go through existing `updateTask` / `updateSubtask` (already log `task.updated` `{changed:['notes']}` / `subtask.updated` and emit `task.changed` / `subtask.changed`). Concurrency: an edit replaces the whole `notes` string, so an agent `add_note` appended between UI load and save is overwritten (last-write-wins, same as today's REST/MCP). Mitigation in UI only: on save, if `task.notes` changed since edit started (SSE refetch), show "Changed by someone else — overwrite?" (compare original snapshot vs current).

## 5. MCP tools

No tool or result-shape changes. CLAUDE.md block (`claude-md-block.ts`) unchanged, `awm init` re-apply not needed. Optional wording tweak deferred (Q4).

## 6. REST & SSE

No new endpoints, bodies or `ServerEvent` types. Invalidation mapping unchanged (`task.changed` / `subtask.changed` already refresh `['task', id]`). `docs/CONTRACT.md`: add one sentence under "Notes semantics": "`notes` and `description` are Markdown source; the web UI renders a safe GFM subset (no raw HTML, no images)." Also one line in README "Data model" section.

## 7. Claude Code plugin

no plugin impact. (No tool names/args/results change; hooks only read `notes` as opaque text; `hooks.json`/`.mcp.json` untouched; no version bump needed.)

## 8. Web UI

**Dependencies** (`packages/web/package.json`): `react-markdown` (pinned major, renders to React elements, raw HTML ignored by default, `urlTransform` hook) + `remark-gfm`. Rejected: `marked`+DOMPurify (HTML-string path, needs `dangerouslySetInnerHTML`), hand-rolled parser (security/maintenance). Est. +~45 KB gzip, eager import (local app; Q3).

| Item | Detail |
|---|---|
| `src/lib/markdown.ts` (new, pure) | `safeUrl(href): string \| null` — allow `http:`, `https:`, `mailto:` and `#anchor`; reject `javascript:`, `data:`, `vbscript:`, `file:`, protocol-relative and relative paths (return null -> render as plain text, no `<a>`). `useRawPref()` hook: localStorage key `awm.markdownRaw` (`'1'`/absent), try/catch around every access. |
| `src/components/Markdown.tsx` (new) | `<Markdown source={string} className?>` — `react-markdown` with `remarkPlugins=[remarkGfm]`, `skipHtml`, `urlTransform=safeUrl`, `components` map: `a` -> `<a target="_blank" rel="noopener noreferrer nofollow">`, `img` -> renders alt text (never loads), `pre`/`code` -> `overflow-x-auto rounded bg-slate-100 dark:bg-zinc-800 font-mono text-xs p-2`, `ul/ol/li`, `h1-h6` (clamped to text-base/sm bold so a `# H1` in a note does not dwarf the page title), `table` (scroll wrapper), `blockquote`, `input[type=checkbox]` (disabled). `p` uses `whitespace-pre-line` so single newlines keep rendering as line breaks like today. Wrapper `break-words min-w-0`. `React.memo` on `source` (SSE refetches re-render often). |
| `src/components/MarkdownBlock.tsx` (new) | Wraps content with a small header action row: `Rendered` / `Raw` segmented toggle (raw = existing `whitespace-pre-wrap` view, so users can always see exact stored text), and `Edit` button (Q1). Edit mode: `<textarea class={input} rows=8 font-mono>` + Save / Cancel; `Ctrl/Cmd+Enter` saves, `Esc` cancels; Save calls `useUpdateTask` / `useUpdateSubtask` with `{notes}` or `{description}`; empty text saves `null`. Props: `{ value: string\|null; onSave(next: string\|null): Promise<void>; label: string; emptyText?: string }`. |
| `TaskPage.tsx` | Replace description `<p>` and notes `<div>` with `<MarkdownBlock>`. Description block shown even when empty (to allow adding one) as "Add description" link-button. `AddNoteForm` unchanged (placeholder gets "Markdown supported"). |
| `SubtaskRow.tsx` | Expanded notes `<p>` -> `<Markdown>` with `text-xs`; Raw/Edit also available in the expanded panel (needs `onSaveNotes` prop; `TaskBody` passes `updateSub.mutate`). |
| `ProjectPage.tsx` | Project description `<p>` -> `<Markdown>` (read-only; project editing is out of scope). |
| UX notes | Toggle state is global (one preference), not per block. Tab focus order: toggle, Edit. All controls have `aria-pressed`/`aria-label`. Dark mode via existing `dark:` classes. Edit textarea `maxLength` = shared limits (20000/10000) using constants from `@awm/shared` if exported, else literals. |

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Task/subtask status | No interaction; editing notes does not change status. A subtask notes edit does not trigger the `todo` -> `in_progress` promotion (it only fires on status changes). |
| Agent disappears | N/A. |
| UI-originated edit | `agentId = null` -> activity "you (UI)"; header `x-awm-agent-id` not sent. |
| Concurrent agent `add_note` while editing | See §4: conflict prompt on save; SSE refetch must not clobber the textarea draft (draft lives in local state; props update only changes the "changed by someone else" flag). |
| Task/subtask deleted while editing | Mutation 404 -> inline error, draft kept. |
| Timestamp paragraphs `[2026-10-07T20:15:00Z] text` | Bracketed text without link target renders literally. Not specially styled (Q5). |
| Plain-text legacy notes | Single newlines preserved (`whitespace-pre-line`); blank lines become paragraphs; leading indentation of 4+ spaces becomes a code block (accepted). |
| Hostile content | `<script>`, `<img onerror>`, `[x](javascript:...)`, `![](http://tracker)` render as inert text / plain alt text. Autolinked bare URLs (GFM) pass through `safeUrl`. |
| Huge notes (20000 chars) | Rendered synchronously; acceptable. Memoized. |
| Notes `null` / whitespace only | Existing "No notes yet." / empty state. |

## 10. Tests

Web has no test runner (`"test": "echo no tests"`). Add `vitest` to `packages/web` (devDependency, `vitest.config` not needed; node env, pure functions only) so `pnpm test` (`pnpm -r test`) covers the helpers; component tests via `react-dom/server` `renderToStaticMarkup` (no jsdom needed).

| File | Cases |
|---|---|
| `packages/web/src/lib/markdown.test.ts` | `safeUrl allows http/https/mailto/#anchor`; `safeUrl rejects javascript: (case, whitespace, entity-obfuscated variants), data:, vbscript:, file:, //host, relative path`; `useRawPref helpers tolerate throwing localStorage` (extract pure `readRaw/writeRaw(storage)`) |
| `packages/web/src/components/Markdown.test.tsx` | `renders fenced code in pre>code`; `renders GFM list and task list`; `escapes raw <script> and onerror html (output has no <script>/on* attrs)`; `javascript: link renders no anchor`; `images render alt text, no <img>`; `external links carry rel=noopener noreferrer nofollow target=_blank`; `single newline preserved` |
| `packages/server/src/services/services.test.ts` (1 case) | `notes and description round-trip markdown verbatim` (fence, backticks, `<script>`, 20000-char boundary) — guards that the server never sanitises/mutates stored source |
| `mcp.test.ts` | none (no MCP change) |

Manual UI checklist:
- [ ] Agent note with code fence, list, table, link renders correctly in light and dark mode.
- [ ] Rendered/Raw toggle works on task description, task notes, subtask notes; preference survives reload; works with localStorage disabled.
- [ ] Edit task notes: Save (Ctrl+Enter), Cancel (Esc), empty -> "No notes yet"; activity shows `task.updated (notes)` by "you (UI)".
- [ ] Edit while an agent appends a note: conflict prompt appears, draft not lost.
- [ ] Paste `<script>alert(1)</script>`, `[x](javascript:alert(1))`, `![](http://example.com/a.png)`: nothing executes, no network image request.
- [ ] Long code line scrolls horizontally, no page overflow at phone width; `# Heading` in a note stays small.
- [ ] Legacy plain-text note with single newlines looks unchanged.

## 11. Implementation steps

| # | Step (one commit each) | Size |
|---|---|---|
| 1 | `web`: add `react-markdown`, `remark-gfm`, `vitest` deps; `"test": "vitest run"` | S |
| 2 | `web/lib/markdown.ts`: `safeUrl`, raw-pref storage helpers + tests | S |
| 3 | `web/components/Markdown.tsx` + element style map + tests | M |
| 4 | Use `<Markdown>` read-only in `TaskPage` (description, notes), `SubtaskRow`, `ProjectPage`; Rendered/Raw toggle (`MarkdownBlock`, view mode only) | M |
| 5 | Edit mode in `MarkdownBlock` + wiring to `useUpdateTask`/`useUpdateSubtask` + conflict prompt (skip if Q1 = no) | M |
| 6 | server test: markdown round-trip case | S |
| 7 | Docs: `CONTRACT.md` sentence, README line; run `pnpm typecheck`, `pnpm test`, `pnpm build`; check bundle size | S |

(No shared/db/services/mcp/plugin steps.) Total: ~M-L, web only.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| Q1 | Does "raw/edit toggle" mean view toggle only (Rendered <-> Raw source), or also in-place editing of notes/description? In-place edit overlaps `ui-editing`. | Both: Rendered/Raw toggle plus a plain textarea Edit for task description, task notes, subtask notes (no preview pane). Drop step 5 if edit should wait for `ui-editing`. |
| Q2 | Library choice. | `react-markdown` + `remark-gfm` (no HTML string path). |
| Q3 | Eager import vs `React.lazy` chunk for the Markdown component (+~45 KB gz). | Eager; revisit if the bundle matters. |
| Q4 | Tell agents Markdown is supported in the CLAUDE.md block / `session-start.mjs`? It changes the protocol and forces plugin + `awm init` re-apply + version bump. | No; agents already write Markdown. Keep "no plugin impact". |
| Q5 | Style the `[ISO-timestamp]` note prefix specially (muted, monospace)? | No (pure Markdown; revisit with `notes-history`). |
| Q6 | Render Markdown in `ActivityTimeline` `note.added` snippets? | No; keep plain truncated text. |
| Q7 | Allow images (remote loads on a LAN tool, tracking/mixed content) later? | No images; show alt text. |
| Q8 | Add `vitest` to `web` (new tooling) vs skipping web tests and relying on the manual checklist? | Add vitest, node env only; safety logic (`safeUrl`) must be tested. |
| Q9 | Hard-wrap behaviour: preserve single newlines (`whitespace-pre-line`, matches today) vs strict CommonMark (joins lines). | Preserve single newlines. |

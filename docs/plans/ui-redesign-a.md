# AWM web UI redesign — "Direction A" implementation spec

Source: 11 static artboards (`Main.dc.html`, `A-Projects`, `A-Overview`, `A-Inbox`, `A-Agents`, `A-Task`, `A-Timeline`, `A-Metrics`, `A-Settings`, `A-List`, `A-Notes`) in the scratchpad `artifact-files/.../project/` folder. Target: `packages/web/src` (React 19, Vite 7, Tailwind v4 via `@tailwindcss/vite`, TanStack Query 5, react-router 7, dnd-kit). The contract is `docs/CONTRACT.md`. Nothing in this spec requires a schema or DB change; the three optional backend items are listed in section 5.

All paths below are relative to `packages/web/src` unless they start with `packages/` or `docs/`.

---

## 1. Design system (extracted from the artboards)

### 1.1 Typography

| Role | Font | Size / weight / extras |
|---|---|---|
| UI base | Hanken Grotesk | 14px, 400, line-height 1.4 (`<body>` of every artboard) |
| Page title (h1) | Hanken Grotesk | 24px, 700, letter-spacing -0.01em (Task page: 26px, line-height 1.2) |
| Section heading (h2 in cards) | Hanken Grotesk | 16px, 600 |
| Coloured group heading (Overview "Needs input · 3") | Hanken Grotesk | 14px, 600, semantic colour |
| Eyebrow / table header | Hanken Grotesk | 12px, 600, uppercase, letter-spacing 0.05em, colour `#5B6270` |
| Secondary text | Hanken Grotesk | 13px (meta rows), 12px (timestamps, chips), colour `#5B6270` |
| Stat value (Overview tiles, Metrics tiles) | Hanken Grotesk | 28px, 700, line-height 1.1-1.15 |
| Project card title | Hanken Grotesk | 17px, 700 |
| Inbox selected question | Hanken Grotesk | 22px, 600, line-height 1.3, max-width 720px |
| Task question (task page card) | Hanken Grotesk | 16px, 600 |
| Notes prose (Notes tab) | Hanken Grotesk | 15px, line-height 1.55, colour `#24272E`, max-width 720px |
| Paths, repo, SHAs, ids, URLs, keycaps, `#142` chips | JetBrains Mono | 12px (11px inside chips), 400/500 |

Google Fonts link used by every artboard:

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap">
```

Recommendation: AWM runs locally / in a cluster, often offline, so bundle the fonts instead of hot-linking: add `@fontsource-variable/hanken-grotesk` and `@fontsource/jetbrains-mono` (400, 500) to `packages/web/package.json` and import them in `main.tsx`; keep `system-ui, sans-serif` / `ui-monospace, monospace` as fallbacks. If hot-linking is preferred, put the `<link>` above in `packages/web/index.html` with `rel="preconnect"` hints; the layout must not depend on the font loading (`font-display: swap`).

### 1.2 Colour palette (light, as drawn) with roles

Neutral

| Token | Hex | Role in the artboards |
|---|---|---|
| `bg` | `#F6F7F9` | Page canvas (every `<main>` background); own-message bubble background in Messages |
| `surface` | `#FFFFFF` | Sidebar, cards, inputs, list rows, selected Inbox row |
| `surface-muted` | `#E9ECF0` | Segmented-control track; active item of the Settings sub-nav |
| `chip-neutral` | `#EEF0F3` | Neutral chips ("waiting on 1", "Todo" status chip, format tag `ntfy`); hairline dividers between rows inside a card |
| `border` | `#E3E6EB` | Card / panel / sidebar borders, tab-bar underline, table header rule, progress-bar track |
| `border-input` | `#D5D9E0` | Input, select, textarea and secondary-button borders |
| `dot-idle` | `#B4BAC4` | Idle agent dot on the board, drag handle `⋮⋮`, dashed "New project" border, timeline "UI edits" bars |
| `col-todo` | `#8A919E` | Todo column square, todo segment of the project stacked bar, hollow subtask circle, neutral activity dots |
| `fg` | `#16181D` | Primary text, primary button background, logo square, active tab underline |
| `fg-body` | `#3D4350` | Body copy, chip text on neutral chips, secondary tab text |
| `fg-prose` | `#24272E` | Rendered notes prose |
| `fg-muted` | `#5B6270` | Secondary text, eyebrows, timestamps, placeholders, inactive tabs |

Accent blue (progress, in progress, selection, links)

| Token | Hex | Role |
|---|---|---|
| `accent` | `#2456D6` | Progress fill, in-progress column square and stacked-bar segment, selected card ring (`box-shadow 0 0 0 2px`), List selected row inset (`inset 3px 0 0`), timeline session bars, link hover, activity dot for claim/in-progress |
| `accent-text` | `#1B3FA6` | Sidebar active item text, text links ("Open task", "All agents", "Show all", commit SHA links), in-progress chip text, "in progress" stat tile value, status select value |
| `accent-bg` | `#EEF2FD` | Sidebar active item background |
| `accent-chip` | `#E4EBFB` | "In progress" chip background |
| `accent-glow` | `#C9D8F8` | Open (still running) timeline session glow (`0 0 0 3px`) |
| `accent-row` | `#F7F9FE` | Background of the in-progress subtask row |

Purple (needs input / questions / "waiting on you")

| Token | Hex | Role |
|---|---|---|
| `purple` | `#6D46E0` | Sidebar project dot "has open questions", "N questions" pill background on the board banner, Inbox selected-row inset, selected option border (2px), "Waiting on you" agent dot, question timeline marker, "asked a question" activity dot |
| `purple-text` | `#4C2DB3` | "needs input" chip text, Inbox count badge text, Answer button text, "Waiting on your answer", question card heading, purple Send button background (task page) |
| `purple-deep` | `#3A2290` | Overview "need your input" tile text |
| `purple-chip` | `#EDE7FE` | "needs input" chip background, Inbox badge background |
| `purple-panel` | `#F3EFFE` | Question banner / question card / Overview tile background |
| `purple-border` | `#D9CDFB` | Question banner / card / tile border, "Answer" ghost-button border, "Needs input" filter pill border |
| `purple-option` | `#B9A9F2` | Option buttons and answer input border on the task-page question card, keycap border of the selected Inbox option |

Amber (blocked, agent idle)

| Token | Hex | Role |
|---|---|---|
| `amber` | `#B86E00` | Blocked column square, blocked segment (projects bar), idle agent dot on Overview / Agents / Projects, blocked timeline marker, "marked blocked" activity dot |
| `amber-text` | `#7A4A00` | "agent idle" / "blocked" / "Blocked" chip text, Overview "Blocked" heading, Agents "Idle" state |
| `amber-chip` | `#FCEFD3` | Amber chip background |
| `amber-bar` | `#E0A030` | Blocked segment in Metrics stacked bars (lighter than the dot) |
| `amber-deep` | `#8A5200` | Overview "blocked" stat tile value |

Green (done, live, delivering)

| Token | Hex | Role |
|---|---|---|
| `green` | `#12925A` | Live agent dot, Done column square, done segment, "Live updates" footer dot, done timeline marker, subtask check mark, "finished" activity dot |
| `green-text` | `#0B5E3A` | "DoD checked" / "Done" / "Delivering" chip text |
| `green-deep` | `#0B6B41` | "agents live" stat tile value, Agents "Live" state, "marked done" text in the session panel |
| `green-chip` | `#DDF3E8` | Green chip background |

Red (destructive, stale, disabled webhook)

| Token | Hex | Role |
|---|---|---|
| `red` | `#C4343F` | Stale agent dot |
| `red-text` | `#8A1C28` | Danger text ("Move to trash", "Re-enable", "Unassign"), stale state, "1 disabled", "Failed" delivery, orphaned chip text |
| `red-bg` | `#FDEFF0` | Orphaned banner / disabled chip background |
| `red-border` | `#F3C4C8` | Orphaned banner border, disabled-webhook card border |
| `red-button` | `#E3A1A8` | Danger outline-button border |

### 1.3 Radii

| Radius | Used for |
|---|---|
| 999px | All chips / pills / count badges, outline filter pills ("Needs input 2", "Show archived") |
| 12px | Cards, panels, list containers, stat tiles, project cards, settings sections |
| 10px | Board cards, option buttons (Inbox), question banner, Inbox textarea, webhook sub-cards, template list container, own-message bubble |
| 8px | Buttons, inputs, selects, sidebar items, tab segmented-control track, agent-presence pill group |
| 7px | Logo square |
| 6px | Segmented-control tab, timeline session bar |
| 5px | Keycap (`1`, `2` in Inbox), webhook format tag |
| 3-4px | Progress bars (3px at 6px height, 4px at 8px height), column colour squares (3px), legend swatches (2-3px) |

### 1.4 Spacing & layout grid

- Sidebar: `flex: 1 1 232px`, padding `20px 14px`, inner gap 24px between groups, 2px between items; item padding `8px 10px`, min-height 28px.
- Main: `flex: 999 1 560px`, padding `24px 28px`, vertical gap 18-20px between header / tab bar / content. The two-pane Inbox has no main padding; its panes pad themselves (`24px 20px 12px` list, `28px 32px` detail).
- Card paddings: board card 12px; list row `12px 16px`; project card 18px; stat tile `14px 16px`; settings section / notes card 20px; question card `16px 18px`; banner `12px 16px`.
- Grids: board `repeat(auto-fit, minmax(min(240px,100%),1fr))` gap 14px; projects `minmax(340px,1fr)` gap 14px; stat tiles `minmax(200px,1fr)` gap 12px; two-column pages use `flex-wrap` with `flex: 3 1 520px` (main) + `flex: 1 1 300px` (aside), gap 24-28px.
- Tab bar: tabs with `padding: 10px 0`, gap 20px, active = `border-bottom: 2px solid #16181D; font-weight: 600`, inactive `#5B6270`; the bar itself has `border-bottom: 1px solid #E3E6EB`; right slot (search / range control) has `padding-bottom: 8px`.
- Breakpoint behaviour: everything is `flex-wrap`; at < ~800px the sidebar wraps above the main area. Minimum touch targets: primary buttons `min-height: 36px`, option buttons 40-44px.

### 1.5 Component styles

Chips / badges: `padding: 1px 8px; font-size: 12px; border-radius: 999px`; semantic chips (`needs input`, status chips, count badges) are weight 600; descriptive chips (`agent idle`, `DoD checked`, `waiting on 1: …`) are weight 400; id chip `#142` is mono 11px. Count badge in the sidebar: same, purple. "N questions" pill on the banner: `padding: 2px 10px`, purple background, white text. Webhook format tag: `#EEF0F3`, radius 5px, `padding: 1px 6px`.

Buttons

| Variant | Style |
|---|---|
| Primary | `padding: 8px 14px; min-height: 36px; background: #16181D; color: #fff; border: 0; radius 8px; weight 600` (large: `9px 16px; min-height 40px`) |
| Secondary | `padding: 7px 12px` (or `6px 12px` in cards, `8px 14px` in page actions); `border: 1px solid #D5D9E0; background: #fff; color: #16181D; font-size: 13px` |
| Danger (outline) | Secondary with `border-color: #E3A1A8; color: #8A1C28; weight 600` |
| Purple CTA | `background: #4C2DB3; color: #fff` (question card Send) |
| Purple ghost | `border: 1px solid #D9CDFB; color: #4C2DB3; weight 600; font-size 13px; background #fff` ("Answer", "Answer in Inbox") |
| Option button | `padding: 12px 14px; min-height: 44px; border: 1px solid #D5D9E0; radius 10px; text-align left; gap 12px` with a mono keycap; selected: `border: 2px solid #6D46E0`, keycap text `#4C2DB3`, keycap border `#B9A9F2` |
| Dashed placeholder | `border: 1px dashed #B4BAC4; radius 12px; background transparent` ("New project" card, empty handoff) |
| Link button | plain text `#1B3FA6` 13px (header actions like "History · 3 versions", "Edit", "Show all") |

Segmented control (Inbox Open/Answered, Agents state filter, List status tabs, Timeline / Metrics range): track `background: #E9ECF0; padding: 3px; radius 8px; gap 4px`; tab `padding: 5px 12px; radius 6px; border 0`; active `background: #fff; weight 600; color #16181D`; inactive `transparent; color #3D4350`. Counts are part of the label ("Open · 3", "All 8").

Outline filter pills (List: "Needs input 2", "Show archived", "Trash 2"): `padding: 6px 12px; radius 999px; border 1px solid #D5D9E0 (purple variant #D9CDFB / text #4C2DB3); background #fff; 13px`.

Inputs: `padding: 7px 10px` (filter bar) / `8px 10px` (forms) / `9px 12px` (answer, note); `border: 1px solid #D5D9E0; radius 8px; background #fff; font: inherit` (13px in filter bars). Mono inputs for paths / URLs. Textareas radius 10px in Inbox, 8px elsewhere.

Progress bar (subtasks): `height: 6px; radius 3px; track #E3E6EB; fill #2456D6`, label `3 / 5` 12px `#5B6270` to the right; width 140px in Overview rows, 200px on the task page header, 220px max in list rows, full width on board cards.

Stacked status bar: `height: 8px (projects) / 14px (metrics total) / 10px (metrics per task); radius 4px; gap 2px; overflow hidden`; segments todo `#8A919E` (projects) or `#B4BAC4` (metrics), in progress `#2456D6`, blocked `#B86E00` (projects) or `#E0A030` (metrics), done `#12925A`. Per-task metrics rows scale the bar width to the longest task.

Agent dot: 8px circle; live `#12925A`, idle `#B4BAC4` (board / list, near the name) or `#B86E00` (Overview, Agents, Projects: idle = attention), stale `#C4343F`, waiting-on-you `#6D46E0`. Column squares: 10px, radius 3px. Activity dots: 8px at `margin-top: 6px`, colour by event kind (purple question, blue claim/subtask, green done, amber blocked, neutral `#8A919E` otherwise).

Timeline: session bar `height 24px; radius 6px; #2456D6` (UI lane `#B4BAC4`); open session `box-shadow 0 0 0 3px #C9D8F8`; markers 9px squares rotated 45° (done green, blocked amber, question purple) at `top: 10px`; axis ticks 12px `#5B6270` with `border-left: 1px solid #EEF0F3`; lane label column 150px.

Tables (Agents page, Metrics agents): header row eyebrow style, `border-bottom: 1px solid #E3E6EB`; body rows `border-bottom: 1px solid #EEF0F3`, padding `14px 18px` (Agents grid `180px 170px 130px 1fr 100px 100px`, min-width 860px, `overflow-x: auto`).

### 1.6 Mapping onto the current Tailwind setup

Current state (checked):

- Tailwind v4, no `tailwind.config.*`; `index.css` is `@import 'tailwindcss';` plus `@custom-variant dark (&:where(.dark, .dark *));` and a `body` background rule (`var(--color-slate-50)` / `var(--color-zinc-950)`).
- Dark mode is class-based: `index.html` applies `.dark` before first paint from `localStorage['awm.theme']`; `hooks/useTheme.ts` + `lib/theme.ts` (`THEME_COLORS = { light: '#ffffff', dark: '#18181b' }` for `<meta name="theme-color">`) + `components/ThemeToggle.tsx` (System / Light / Dark cycle). `lib/theme.test.ts` covers the helpers.
- Colours are hard-coded Tailwind palette classes everywhere (`slate-*` light / `zinc-*` dark, `blue`, `violet`, `amber`, `emerald`, `rose`, `sky`) with a `dark:` twin on every class. Shared class strings live in `lib/ui.ts` (`btn`, `btnPrimary`, `btnDanger`, `input`, `card`, `mutedText`, `label`, `selectedRing`), `lib/format.ts` (`statusClasses`), `lib/metrics.ts` (`METRICS_BAR_CLASSES`), `lib/timeline.ts` (`MARKER_CLASSES`), `components/LiveDot.tsx`, `StatusBadge.tsx`, `ProgressBar.tsx`, `DodChip.tsx`, `TaskCard.tsx` (`chip`), `TaskFilterBar.tsx` (`pill`).

Recommended token introduction (keeps dark mode and the `dark:` variant working):

1. In `index.css`, define raw values per theme on `:root` / `:root.dark`, and expose them to Tailwind with `@theme inline` so utilities resolve to `var(--…)` at runtime (one class, both themes; no `dark:` twin needed for tokenised colours):

   ```css
   @import 'tailwindcss';
   @custom-variant dark (&:where(.dark, .dark *));

   :root {
     color-scheme: light;
     --awm-bg: #F6F7F9; --awm-surface: #FFFFFF; --awm-surface-muted: #E9ECF0; --awm-chip: #EEF0F3;
     --awm-border: #E3E6EB; --awm-border-input: #D5D9E0; --awm-divider: #EEF0F3;
     --awm-fg: #16181D; --awm-fg-body: #3D4350; --awm-fg-muted: #5B6270; --awm-fg-prose: #24272E;
     --awm-dot-idle: #B4BAC4; --awm-col-todo: #8A919E;
     --awm-accent: #2456D6; --awm-accent-text: #1B3FA6; --awm-accent-bg: #EEF2FD; --awm-accent-chip: #E4EBFB; --awm-accent-glow: #C9D8F8; --awm-accent-row: #F7F9FE;
     --awm-purple: #6D46E0; --awm-purple-text: #4C2DB3; --awm-purple-deep: #3A2290; --awm-purple-chip: #EDE7FE; --awm-purple-panel: #F3EFFE; --awm-purple-border: #D9CDFB; --awm-purple-option: #B9A9F2;
     --awm-amber: #B86E00; --awm-amber-text: #7A4A00; --awm-amber-chip: #FCEFD3; --awm-amber-bar: #E0A030; --awm-amber-deep: #8A5200;
     --awm-green: #12925A; --awm-green-text: #0B5E3A; --awm-green-deep: #0B6B41; --awm-green-chip: #DDF3E8;
     --awm-red: #C4343F; --awm-red-text: #8A1C28; --awm-red-bg: #FDEFF0; --awm-red-border: #F3C4C8; --awm-red-button: #E3A1A8;
     --awm-primary-btn: #16181D; --awm-primary-btn-fg: #FFFFFF;
   }
   :root.dark {
     color-scheme: dark;
     /* proposal; verify contrast (WCAG AA on text) before shipping */
     --awm-bg: #0F1115; --awm-surface: #16181D; --awm-surface-muted: #1F232B; --awm-chip: #232833;
     --awm-border: #262B35; --awm-border-input: #333945; --awm-divider: #1E222A;
     --awm-fg: #E8EAEE; --awm-fg-body: #C6CAD2; --awm-fg-muted: #8A919E; --awm-fg-prose: #D8DBE0;
     --awm-dot-idle: #4B5260; --awm-col-todo: #6B7280;
     --awm-accent: #5B8CFF; --awm-accent-text: #9DB7FF; --awm-accent-bg: #16223F; --awm-accent-chip: #1B2A4F; --awm-accent-glow: #2A3F73; --awm-accent-row: #161B26;
     --awm-purple: #8B6CF0; --awm-purple-text: #C4B5FA; --awm-purple-deep: #DDD3FC; --awm-purple-chip: #2A2050; --awm-purple-panel: #1E1836; --awm-purple-border: #3D2F6B; --awm-purple-option: #4E3C8A;
     --awm-amber: #E0A030; --awm-amber-text: #F2C879; --awm-amber-chip: #3A2A10; --awm-amber-bar: #E0A030; --awm-amber-deep: #F2C879;
     --awm-green: #2FB375; --awm-green-text: #8EE2B8; --awm-green-deep: #8EE2B8; --awm-green-chip: #12301F;
     --awm-red: #E05A64; --awm-red-text: #F3A3AA; --awm-red-bg: #3A1418; --awm-red-border: #5C2229; --awm-red-button: #7A2E36;
     --awm-primary-btn: #E8EAEE; --awm-primary-btn-fg: #16181D;
   }

   @theme inline {
     --font-sans: 'Hanken Grotesk Variable', 'Hanken Grotesk', system-ui, sans-serif;
     --font-mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
     --color-bg: var(--awm-bg); --color-surface: var(--awm-surface); --color-surface-muted: var(--awm-surface-muted);
     --color-chip: var(--awm-chip); --color-line: var(--awm-border); --color-line-input: var(--awm-border-input); --color-divider: var(--awm-divider);
     --color-fg: var(--awm-fg); --color-fg-body: var(--awm-fg-body); --color-muted: var(--awm-fg-muted); --color-prose: var(--awm-fg-prose);
     --color-accent: var(--awm-accent); /* …one --color-* per token above… */
     --radius-card: 12px; --radius-board: 10px; --radius-ctl: 8px; --radius-seg: 6px; --radius-key: 5px;
   }
   body { background-color: var(--awm-bg); color: var(--awm-fg); }
   ```

   Utilities then read `bg-bg`, `bg-surface`, `border-line`, `text-muted`, `bg-accent`, `text-purple-text`, `rounded-card`, `font-mono`, etc. The existing `dark:` variant and the Tailwind palette keep working for anything not migrated yet, so the migration can be incremental (task 1 migrates the shared primitives; each view task migrates its own classes).
2. Update `lib/theme.ts` `THEME_COLORS` to `{ light: '#F6F7F9', dark: '#0F1115' }` and the fallback `#ffffff` / `#18181b` literals in the `index.html` no-flash script (the script says "keep in sync"); adjust `lib/theme.test.ts`.
3. Replace the class strings in `lib/ui.ts` with token classes (`btn` = secondary, `btnPrimary`, `btnDanger`, add `btnPurple`, `btnGhostPurple`, `btnLink`, `input`, `inputMono`, `card`, `chip`, `chipTone(tone)`, `segTrack` / `segTab(active)`, `pillOutline(active, tone)`, `eyebrow`, `selectedRing`) and re-point `statusClasses`, `METRICS_BAR_CLASSES`, `MARKER_CLASSES`, `LiveDot`, `ProgressBar`, `DodChip`, `StatusBadge` to them. Status colours: todo = neutral, in_progress = accent, blocked = amber, done = green.
4. Agent-state colour semantics change slightly: idle is **grey** next to a name on cards/rows (`dot-idle`) but **amber** in attention contexts (Overview, Agents, Projects). Give `LiveDot` an `emphasis?: boolean` prop (default false = grey idle) rather than two components.

---

## 2. App shell

### 2.1 Sidebar (all artboards)

Left column, white, `border-right: 1px solid #E3E6EB`, three stacked groups + footer:

1. Brand row: 26px black square with "A" (7px radius, 12px/700 white) + "Agent Working Manager" (600). Links to `/`.
2. Global nav: **Inbox** with a purple count badge (total open questions; hidden at 0), **Overview**, **Agents** with a muted "N live" suffix (12px). Active item: `background #EEF2FD; color #1B3FA6; weight 600; radius 8px`.
3. Projects group: on the board artboard an eyebrow "PROJECTS" (12px/600 uppercase, `#5B6270`), on the others an "All projects" item (active on `/`); then one item per project (name, truncated) with an 8px purple dot on the right when the project has open questions; the current project is the active item; last item "+ New project" in muted colour (opens the New project modal / navigates to `/?new=1`).
4. Footer (`margin-top: auto`): green 8px dot + "Live updates" 12px muted. Status variants map to the existing `ConnectionIndicator` (`open` green, `connecting` amber pulsing, `closed` red + "Offline"). The existing header controls (ShortcutHelp `?`, ThemeToggle, NotificationSettings) are not drawn; place them as small icon buttons in the same footer row (right-aligned) so no feature is lost.

Narrow screens (< `md`): collapse the sidebar into a top bar (brand + Inbox badge + a menu button that reveals the nav as a sheet); the artboards simply wrap, which is acceptable as the fallback.

### 2.2 Project header (Board, List, Timeline, Metrics, Notes, Settings)

- Left: h1 project name (24px/700), below it a mono 12px muted line `C:\code\AgentWorkingManager · github.com/owner/AgentWorkingManager` (rootPath · repoUrl host/path, or githubRepo). The description is not shown in the header (it moves to Settings > General).
- Right (Board and List only): an **agent presence group** (white bordered pill, radius 8px, `padding 6px 12px`, 13px; each agent = 8px dot + name; idle agents muted grey, live green) and the primary **New task** button. The presence group lists the project's agents (`useProjectAgents`), stale last.

### 2.3 Project tab bar

Tabs: **Board · List · Timeline · Metrics · Notes · Settings** (`role="tablist"`). Right slot: on Board a search box (200px, placeholder "Search tasks  /") + an "Agent: all" dropdown button; on Timeline / Metrics the range segmented control; nothing on List (its filters live in the content), Notes and Settings.

### 2.4 Comparison with `App.tsx` / `components/Layout.tsx`

Current routes (`App.tsx`): `/` ProjectsPage, `/overview` OverviewPage, `/projects/:projectId` ProjectPage (List/Board toggle persisted in `localStorage['awm.view.<id>']` via `hooks/useProjectView.ts`), `/projects/:projectId/tasks/:taskId` TaskPage, `/projects/:projectId/timeline` TimelinePage, `/projects/:projectId/webhooks` WebhooksPage, `*` not found. `Layout.tsx` is a top header bar (brand, Projects / Overview links, ShortcutHelp, ThemeToggle, NotificationSettings, ConnectionIndicator) + `max-w-6xl` centered main.

Target routes:

| Route | Status | Element |
|---|---|---|
| `/` | exists (restyle) | ProjectsPage |
| `/overview` | exists (restyle) | OverviewPage |
| `/inbox` | **new** | InboxPage |
| `/agents` | **new** | AgentsPage |
| `/projects/:projectId` (index) | exists; becomes the Board | ProjectLayout > BoardPage |
| `/projects/:projectId/list` | **new** (was a toggle) | ProjectLayout > ListPage |
| `/projects/:projectId/timeline` | exists (moves into the tab layout) | ProjectLayout > TimelinePage |
| `/projects/:projectId/metrics` | **new** (was the collapsible `ProjectMetricsPanel`) | ProjectLayout > MetricsPage |
| `/projects/:projectId/notes` | **new** (was the aside) | ProjectLayout > NotesPage |
| `/projects/:projectId/settings` | **new** (absorbs Webhooks, DoD card, Templates / Milestones modals, repo URL editor, GitHub import, Export, trash entry) | ProjectLayout > SettingsPage |
| `/projects/:projectId/webhooks` | keep as `<Navigate to="../settings#webhooks" replace />` | — |
| `/projects/:projectId/tasks/:taskId` | exists (restyle; rendered outside ProjectLayout, with its own breadcrumb, the sidebar still marks the project active) | TaskPage |

Shell components to create: `components/shell/AppShell.tsx` (replaces `Layout.tsx`: sidebar + `<Outlet/>`), `components/shell/Sidebar.tsx`, `components/shell/ProjectLayout.tsx` (header + tab bar + `<Outlet/>`; provides project / agents via context or re-queries), `components/shell/ProjectTabs.tsx`, `components/shell/MobileTopBar.tsx`. `useProjectView.ts` and the `ViewToggle` in `ProjectPage.tsx` are retired (the view is the route; a `/projects/:id` redirect to `/list` when the stored preference was `list` is optional).

Data for the shell: `useProjects()` (names, `openQuestions` → purple dot + Inbox badge = sum), new `useAgents()` hook on `GET /api/agents` (`keys.agents()` already exists and is invalidated on `agent.changed`) → "N live" via `agentState()` on the 15 s `useTick()`, `useLiveStatus()`.

---

## 3. Views

Each subsection: layout → components / states → interactions → existing code → gaps → data.

### 3.1 Project board (`Main.dc.html`) → `/projects/:id`

Layout: project header + tab bar (search + "Agent: all" on the right) → single-line **questions banner** → 4-column board (`auto-fit minmax(240px)`).

Components / states:
- Questions banner (purple panel, radius 10px): "2 questions" purple pill · `<strong>worktree-ui</strong> asks on "GitHub import: …": Should unmapped…` (first open question, truncated) · "Answer in Inbox" purple ghost link → `/inbox?project=<id>` (or `?question=<id>`).
- Column header: 10px colour square (todo `#8A919E`, in progress `#2456D6`, blocked `#B86E00`, done `#12925A`) + name (600) + count (13px muted). The Done header shows "Archive 2" (a link) instead of the count when archivable tasks exist.
- Cards (white, radius 10px, padding 12px, gap 8px): title 600; chip row (`waiting on 1: Delivery log pagination` neutral, `#142` mono id chip, `needs input` purple 600, `agent idle` amber, `DoD checked` green); progress bar + `3 / 5`; footer 12px muted: agent dot + name (idle dot grey) or "Unassigned", and `timeAgo`. Keyboard-selected card: `box-shadow 0 0 0 2px #2456D6`.
- Columns have **no** background (cards sit on the `#F6F7F9` canvas); the current `KanbanColumn` uses `bg-slate-100` + a highlight ring while dragging (keep the ring, drop the fill).

Interactions: card click → task page (`taskHref`, focuses the question when any); drag between columns / within a column; Alt+Arrow; j/k/h/l; `/` focuses search; `n` new task; "Agent: all" opens a select (agent filter from the URL `agent` param); "Archive 2" → existing confirm dialog.

Existing: `pages/ProjectPage.tsx` (board mode), `components/KanbanBoard.tsx`, `KanbanColumn.tsx`, `TaskCard.tsx` (`compact`), `TaskFilterBar.tsx`, `QuestionPrompt.tsx` (currently a full answer form per question on the project page), `lib/board.ts`, `lib/taskFilters.ts`, `hooks/useListSelection.ts`, `useHotkeys.ts`, "New task" modal (`NewTaskForm` in ProjectPage), `ConfirmDialog` for Archive done.

Gaps: (a) split `ProjectPage.tsx` into `pages/project/BoardPage.tsx` + `ListPage.tsx` with shared hooks (`hooks/useProjectTasks.ts`: filters, counts, taskIndex, selection); (b) `TaskCard` `variant="board"` styling (chip row under the title, footer row, no delete `x` on board cards — delete lives on the task page); (c) `KanbanColumn` header redesign with the colour square and the "Archive N" link; (d) questions banner component `components/QuestionsBanner.tsx` replacing the per-question `QuestionPrompt` list on the board; (e) filter bar reduced to search + agent for the board (milestone / date / archived / trash toggles move to the List tab; the board can keep them behind a "More filters" disclosure so URL filters stay reachable); (f) `DodChip` gains a positive "DoD checked" state (green) for done tasks whose check is complete (today it renders nothing in that case).

Data: all present — `useProject`, `useTasks(projectId, filter)`, `useProjectAgents`, `useProjectQuestions(projectId, 'open')`, `useMoveTask`, `useArchiveDone`, `useMilestones` (milestone chip names), `useGithubStatus` no longer needed here.

### 3.2 Projects (`A-Projects.dc.html`) → `/`

Layout: header "Projects" + subline `3 projects · 2 agents live · 3 questions waiting` + primary "New project"; grid `minmax(340px,1fr)` of cards; a dashed "New project" card at the end; shortcut footer `j / k select · Enter open · n new project`.

Card: title (17px/700) + "N waiting" purple chip (when `openQuestions > 0`); mono rootPath; description (`#3D4350`, plain text, clamp 2 lines); 8px stacked status bar (todo/in progress/blocked/done by `taskCounts`); counts row `3 todo · 2 in progress · 1 blocked · 2 done` (13px) + `14 archived` muted; footer (top divider): agents line (`main, worktree-ui live` with green dot / `docs-writer idle` with amber dot / `No agents connected`) and `active just now`. Selected card ring.

Interactions: card → `/projects/:id`; dashed card / button / `n` → New project modal (exists, `NewProjectForm`); j/k/Enter.

Existing: `pages/ProjectsPage.tsx` (`ProjectCard` with chips, `NewProjectForm`, hotkeys, selection). Gaps: stacked bar (`components/ui/StatusStackBar.tsx`, shared with Metrics), agents line (needs all agents grouped by `projectId`), "active N ago", subline counts, dashed card, shortcut footer.

Data: `useProjects()` (`taskCounts`, `archivedCount`, `openQuestions`, `updatedAt`); new `useAgents()` grouped by project for the agents line and the "agents live" subline. "active N ago": use `max(project.updatedAt, agents[].lastSeenAt)` client-side; it is an approximation (the project row's `updatedAt` only changes on project edits). Exact "last activity" would need `lastActivityAt` on `ProjectWithCounts` (optional backend, see section 5).

### 3.3 Overview (`A-Overview.dc.html`) → `/overview`

Layout: header "Overview" + subline; 4 stat tiles (`3 need your input` purple panel → `/inbox`; `1 blocked` → `#blocked`; `3 in progress` → `#progress`; `2 agents live` → `/agents`); below, two columns: left `flex 3 1 520px` with three sections, right aside `flex 1 1 300px` "Agents" (+ "All agents" link).

Sections (each a white list container, rows `12px 16px`, divided by `#EEF0F3`):
- **Needs input · 3** (heading `#4C2DB3`): row = project eyebrow (12px muted) / task title (600) / the question text in quotes (13px `#3D4350`); right: asker dot + `worktree-ui · 4m`; "Answer" purple ghost button → `/inbox?question=<id>`.
- **Blocked · 1** (heading `#7A4A00`): project / title; `agent idle` amber chip when the assignee is idle; `reviewer · 38m`.
- **In progress · 3** (heading `#1B3FA6`): project / title; 140px progress bar `3 / 5`; agent dot + `main · now`.
- Aside **Agents**: rows = dot + name (600) with project name right-aligned (12px muted), second line = current task title, or `Waiting on your answer` (purple) when the agent has an open question, or `Idle 38m · <task>`.

Existing: `pages/OverviewPage.tsx` (uses `useOverview`, `TaskCard` per group, `AgentRow`), `lib/format.ts` `overviewGroupLabel`, shared `overviewGroupOf` / `OVERVIEW_GROUPS`. Gaps: stat tiles, row layout instead of cards (`components/overview/TaskRow.tsx`), the quoted question text (not in `OverviewTask`), "Waiting on your answer" / "Idle 38m" derivations, anchors.

Data: `GET /api/overview` gives tasks (`openQuestions`, `status`, `assignedAgent`, `subtaskCounts`, `orphaned`, `projectName`) and agents (`projectName`). The question text requires the open-question list: reuse the cross-project hook from the Inbox (`useOpenQuestions()`, fan-out over `useProjectQuestions(projectId, 'open')` for projects with `openQuestions > 0`) and index by `taskId` (newest open question per task). Optional backend alternative: add `latestQuestion: {id, question, askedByName, createdAt} | null` to `OverviewTask` (section 5).

### 3.4 Inbox (`A-Inbox.dc.html`) → `/inbox` (new)

Layout: two panes without main padding. Left pane (`flex 1 1 360px`, right border): header "Inbox" + segmented **Open · 3 / Answered**; question rows (`14px 20px`, top borders): meta line `AgentWorkingManager · worktree-ui` + `4m`; question text (600); task title (13px `#3D4350`) with an `agent idle` chip when relevant. Selected row: white background + `inset 3px 0 0 #6D46E0`, `aria-current`. Footer: shortcuts `j / k next, previous · 1–9 pick an option · Ctrl Enter send`.

Right pane (`flex 2 1 520px`, padding `28px 32px`): breadcrumb `AgentWorkingManager / <task title (600)>` + status chip (`In progress`) and an "Open task" link; asker line (dot + `<strong>worktree-ui</strong> asked 4 minutes ago and is waiting`); question (22px/600); optional description paragraph (not in the API — omit, or show the subtask name when `subtaskId` is set); **option buttons** (keycap `1`, `2`; selected = 2px purple border); label "Add a note to your answer (optional)" + textarea (3 rows, radius 10px); actions: **Send answer** (primary, large), **Skip for now** (secondary), hint "The agent resumes as soon as you answer."; two info cards: **Subtasks 1 / 4** (✓ green done, ● blue in progress + 600, ○ grey todo) and **Latest note from the agent** (last paragraph of `task.notes`).

Interactions: row click / j / k select; `1-9` select an option; Ctrl+Enter / Send answer → `POST /api/questions/:id/answer` with `answer = option + (note ? "\n\n" + note : "")` (the API takes a single string; free text alone when no option is picked); Skip for now → select the next open question (client-only); a "Dismiss" (cancel) action should stay available (existing `useCancelQuestion`) as a secondary link; "Answered" tab lists resolved questions (`status=answered`, newest first) read-only with the answer shown; `?question=<id>` deep link selects a row; `?project=<id>` pre-filters.

Existing: `components/QuestionPrompt.tsx` (option buttons, textarea, Ctrl+Enter, Dismiss, 409 handling), `useAnswerQuestion`, `useCancelQuestion`, `useProjectQuestions(projectId, status)`, `useTask(id)` (subtasks, notes, status, title), `hooks/useListSelection.ts` + `useHotkeys.ts` (j/k/digits), `lib/format.ts` `agentState` / `timeAgo`, `StatusBadge`.

Gaps: the page itself (`pages/InboxPage.tsx`, `components/inbox/QuestionList.tsx`, `QuestionDetail.tsx`, `OptionButtons.tsx`), the cross-project question list hook (`api/queries.ts` `useOpenQuestions()` / `useQuestionsAcross(status)` built with TanStack `useQueries` over the projects that have `openQuestions > 0`; for "Answered" fan out over all projects), pure helpers in `lib/inbox.ts` (`composeAnswer(option, note)`, `sortQuestions`, `latestNoteParagraph(notes)`, `selectNext(ids, current)`), key handling for digits while the textarea is focused (digits only when focus is not in a text field; `isTypingTarget` exists in `lib/shortcuts.ts`).

Backend: none required. Optional `GET /api/questions?status=open|answered&limit=` (one request, cross-project) — section 5. SSE: `question.changed` already invalidates `['questions', projectId]` and `['projects']`, so the fan-out refreshes.

### 3.5 Agents (`A-Agents.dc.html`) → `/agents` (new)

Layout: header "Agents" + subline "Every agent registered through the MCP server, across projects." + segmented filter **All · 5 / Live · 2 / Idle · 2 / Stale · 1**; optional red banner `1 orphaned task. ci-fixer stopped responding 2 days ago while holding "…" in billing-api` + **Unassign** (danger outline); table card (grid `180px 170px 130px 1fr 100px 100px`, min-width 860px): Agent · Project · State · Current task · Session · Last seen; explanatory paragraph below.

Row states: **Live** (green, 600), **Waiting on you** (purple dot + text; second line `Asked: <question>` purple), **Idle** (amber; second line `Asked: …` when it has an open question, or a `blocked` amber chip next to the task), **Stale** (red; row text muted; `orphaned` red chip next to the task). Current task shows a 220px progress bar `3 / 5` for in-progress tasks. Session: `1h 12m` for a live agent, `ended` otherwise. Last seen: `timeAgo(lastSeenAt)`.

Interactions: filter tabs; row click → the task page (or the Inbox for "Waiting on you"); Unassign → `PATCH /api/tasks/:id {assignedAgentId: null}`.

Existing: `GET /api/agents` route (`routes/agents.ts`, returns `Agent[]` with `projectId`, `sessionLabel`, `registeredAt`, `lastSeenAt`, `staleAt`); `keys.agents()`; `agentState`, `LiveDot`, `OrphanedPill`, `ProgressBar`, `useUpdateTask`.

Gaps: `pages/AgentsPage.tsx`, `components/agents/AgentsTable.tsx`, `OrphanedBanner.tsx`, hooks `useAgents()` (new, trivial), `useAgentsIndex()` joining agents with project names (`useProjects`) and current tasks; pure `lib/agents.ts`: `agentRowState(agent, openQuestionByAgent, now)` (`live | waiting | idle | stale`), `sessionDuration(agent, now)` (each Claude Code session is its own agent, so `lastSeenAt - registeredAt` is the session length; `ended` when not live), `filterCounts`.

Data: current task = `GET /api/overview` tasks by `assignedAgentId` (covers in-progress, blocked and needs-input tasks; an assigned `todo` task is not shown — acceptable, note in the UI copy); open question per agent = the Inbox hook, matched on `askedByAgentId`; orphaned tasks = overview tasks with `orphaned: true`. No backend change required; optional `projectName` + `currentTask` on `/api/agents` (section 5).

### 3.6 Task (`A-Task.dc.html`) → `/projects/:id/tasks/:taskId`

Layout: breadcrumb `AgentWorkingManager / Board / t-29` (mono id); h1 26px; description paragraph (`#3D4350`, max 760px); two columns: main `flex 3 1 520px` (gap 24px), aside `flex 1 1 300px`.

Main column, in order:
1. **Question card** (purple panel): heading `worktree-ui is waiting for your answer` + `asked 4m ago`; question 16px/600; option buttons (white, `#B9A9F2` border, 40px); inline row: text input "Or write your own answer" + purple **Send**.
2. **Subtasks** heading + 200px progress `1 of 4`; white list: rows `11px 16px` with a 16px checkbox, label (done = muted + line-through; in progress = 600 + `In progress` blue chip + row background `#F7F9FE`), optional mono commit link (`a41c9e2`, `#1B3FA6`) on the right; last row = "Add a subtask" input + Add button.
3. **Files and commits**: mono 12px table rows `path · file` / `a41c9e2 · read labels with pagination · commit`.
4. **Notes**: header with links `History · 3 versions` and `Edit`; white card with the rendered notes; below, inline "Append a note for the agent" input + Add note.
5. **Handoff and Definition of Done**: dashed placeholder text when the task is not done / has no summary; otherwise the `HandoffCard` + the DoD checklist (the mock merges both under one heading).
6. Footer actions (top border): **Archive (done tasks only)** (disabled unless done / archived → "Unarchive"), **Move to trash** (danger outline).

Aside: property card (rows divided by `#EEF0F3`): **Status** select (value in blue 600) · **Assignee** (dot + name + underlined "Unassign") · **Blocked by** (list with ✓ for done prerequisites + "Add dependency" link → select) · **Blocks** (links) · **GitHub issue** (mono `owner/repo#138`) · **Updated** (`4m ago`); the Milestone select and "Create GitHub issue" / "Unlink" belong in this card too (not drawn; keep). Below: **Activity** card with coloured dots (purple asked, neutral note, green completed subtask, blue claimed, neutral imported) and `agent · action` + timestamp.

Interactions: all existing — inline title/description edit (`InlineText`), status select, unassign, dependencies, subtask toggle / rename / reorder / delete, links add/remove, notes edit / history / append, DoD toggles, archive, trash, restore banner, orphaned banner, GitHub export/unlink, `?focus=question`.

Existing: `pages/TaskPage.tsx` (everything above, in a different arrangement), `SubtaskRow.tsx`, `LinkList.tsx`, `NotesEditor.tsx`, `NoteHistory.tsx`, `HandoffCard.tsx`, `DependencyChips.tsx`, `QuestionPrompt.tsx`, `QuestionHistory.tsx`, `ActivityTimeline.tsx` (`describeActivity`, `actorLabel`), `OrphanedPill`, `DodChip`, `StatusBadge`, `ProgressBar`, `MarkdownText` / `MarkdownToggle`.

Gaps: breadcrumb (`components/Breadcrumb.tsx`), property card (`components/task/PropertyCard.tsx`) replacing the chip row + inline selects, `SubtaskRow` checkbox variant (checkbox = done toggle; the status select stays in the row's expanded details for `blocked`), `LinkList` table variant (kind column), notes header links, the merged Handoff/DoD section with the dashed empty state, the inline question card variant of `QuestionPrompt` (`variant="card"`: horizontal input + purple Send; keep Dismiss as a text link), activity dot colouring (`lib/activityTone.ts`: map `Activity.type` + payload status → tone), footer actions. The mono `t-29` id in the breadcrumb is the nanoid (show the first 6-8 chars, title attribute full id).

Data: `useTask(id)` (TaskDetail: subtasks with `commits`, `files`, `questions`, `activity`, `summary`, `dodCheck`, `blockedByTasks`, `blocks`, `externalRef`), `useProject`, mutations already wired. No backend change.

### 3.7 Timeline (`A-Timeline.dc.html`) → `/projects/:id/timeline`

Layout: project header (no New task button) + tab bar with the range segmented control (`6h / 24h / 7d / 30d`) in the right slot; a description line (left: "Bars are sessions of writes… A gap over 15m starts a new session."; right: legend: blue bar "Agent session", grey bar "UI edits", diamonds Done / Blocked / Question); chart card (lane label column 150px: dot + name 600, `4 sessions · 5h 40m` 12px; axis row with ticks; lanes 76px tall, bars 24px, markers at top; "You (UI)" lane last); **Selected session** panel below the chart (eyebrow, `main · 12:26 to now` 17px/600, `1h 12m · 23 writes · still running`; "Tasks touched" list with right-aligned notes `3 subtasks done` / `marked done` in green).

Interactions: range tabs (`1`-`4` hotkeys exist), bar click / hover selects a session (pinned on click), task links.

Existing: `pages/TimelinePage.tsx` (RangeTabs, Legend, truncated banner, empty states), `components/timeline/TimelineChart.tsx` (lanes, bars, markers, `Details` popover with task links), `lib/timeline.ts` (`TIMELINE_RANGES` = 1h / 6h / 24h / 7d, `chartWindow`, `axisTicks`, `barLayout`, `sessionLabel`, `MARKER_CLASSES`), `useTimeline`.

Gaps: move into `ProjectLayout` (drop the back link / own h1; the range control renders into the tab bar's right slot via a `TabBarSlot` portal or a prop on `ProjectLayout`), restyle lanes (dot + sessions summary per lane: count + total duration computed from `lane.sessions`), bar size / radius / open-session glow, the selected-session panel as a sibling below the chart instead of the in-chart popover, legend placement. Range set: the mock has 30d (server allows up to 31 days) and no 1h; recommend `6h / 24h / 7d / 30d` (update `TIMELINE_RANGES`, `tickStep`, the `1-4` hotkeys and `lib/timeline.test.ts`). "Tasks touched … 3 subtasks done / marked done" needs per-task counts in the session — `TimelineSession` carries task ids (used by `TaskLinks`); if it lacks per-task completion counts, show the plain task list (as today) and treat the right-hand note as optional.

Data: `GET /api/projects/:id/timeline` — no change.

### 3.8 Metrics (`A-Metrics.dc.html`) → `/projects/:id/metrics` (new tab)

Layout: project header + tab bar with `7d / 30d / All` segmented control; 4 stat tiles (Tasks completed · Subtasks completed · Median cycle · Average cycle); two cards: **Time in status** (`flex 3 1 480px`; header with legend Todo `#B4BAC4` / In progress `#2456D6` / Blocked `#E0A030`; "All tasks" row with `41% todo · 44% in progress · 15% blocked` and a 14px stacked bar; per-task rows: title (ellipsis, 240px) · 10px stacked bar whose width is proportional to the task's total · duration right-aligned; footer "Showing 5 of 24 tasks, longest first. Archived tasks are hidden. Show all") and **Agents** (`flex 2 1 380px`; table Agent · Sessions · Total · Longest · Done `9 / 40`; footer "Done counts tasks / subtasks completed in this window.").

Interactions: range control; "Show all" expands the task list; row click → task; the existing per-task subtask expansion (`includeSubtasks`) can stay as a disclosure on each row.

Existing: `components/ProjectMetricsPanel.tsx` (stats, `AgentsTable`, `TaskRow` with `StatusBar`, `Legend`, expansion with the `includeSubtasks` query), `lib/metrics.ts` (`METRICS_RANGES`, `statusShares`, `formatDuration`, `METRICS_BAR_CLASSES`), `useProjectMetrics` (60 s refetch).

Gaps: `pages/project/MetricsPage.tsx` built from the panel's pieces (`components/metrics/StatTile.tsx`, `TimeInStatusCard.tsx`, `AgentsCard.tsx`); the "longest first" sort and the top-5 / "Show all" behaviour are client-side (`lib/metrics.ts`: `sortByTotal`, `totalMs`, `sharesText`); the percentages line; the `Done` column loses the "Last active" column (keep it hidden on small screens or drop); the `localStorage['awm.metrics.open']` collapsed state is retired. Range ids: check `METRICS_RANGES` ids match `7d / 30d / all`.

Data: `GET /api/projects/:id/metrics` — no change (`totals.statusMs`, `totals.taskCount`, `tasks[].statusMs`, `agents[]`, `cycleMs`).

### 3.9 Settings + Webhooks (`A-Settings.dc.html`) → `/projects/:id/settings` (new tab)

Layout: project header + tab bar; left anchor nav (`flex 1 1 170px`; items General · Definition of Done · Templates · Webhooks (with red `1 disabled` suffix) · GitHub · Export and trash; active item `background #E9ECF0; 600`) + content column (`max-width 860px`) of white sections (padding 20px, gap 20px), each with an `id` anchor:

1. **General**: Name, Root path (mono), Repository URL (mono) + hint "Used to link files and commits on tasks.", Description (Markdown) textarea, **Save changes** primary. → `PATCH /api/projects/:id` (`UpdateProjectInput` has `name`, `rootPath`, `repoUrl`, `description`, `githubRepo`, `definitionOfDone`). Show the 400 message inline (bad repo URL).
2. **Definition of Done**: heading + "Edit list" secondary; hint "Agents confirm each item when they mark a task done."; ordered list. → existing `DefinitionOfDoneCard` logic (editor = one item per line, `problemOf` validation).
3. **Task templates**: heading + "New template"; list rows `name · N steps` (click → edit). → `TemplatesModal.tsx` content (create / edit / delete with 409 handling) rendered inline or as modals opened from this section. Milestones (not drawn) get the same treatment as a sibling section "Milestones" (`MilestonesModal.tsx` content; its "Show tasks" action navigates to `/list?milestone=<id>`).
4. **Webhooks**: heading + "Add webhook" primary; intro text (retry policy); one sub-card per webhook (border `#E3E6EB`, or `#F3C4C8` when disabled): name · format tag · status chip (`Delivering` green / `Disabled after 10 failures` red) · Enabled checkbox or **Re-enable** danger button; masked URL mono; `3 events · questions, blocked, done · last delivery HTTP 200, 4m ago`; buttons Send test · Deliveries · Edit (+ Delete); disabled card shows a **Recent deliveries** grid (`Failed · task.status_changed · HTTP 404 · channel_not_found · 1h ago`). → `pages/WebhooksPage.tsx` `WebhookRow` + `components/WebhookForm.tsx` (modal) + `DeliveryLog.tsx` / `DeliveryStatusChip`, `useWebhooks`, `useUpdateWebhook`, `useTestWebhook`, `useDeleteWebhook`, `useWebhookDeliveries`, `useRetryDelivery`.
5. **GitHub**: "Linked to `owner/AgentWorkingManager`. Import open issues as tasks." + **Import issues** → `GithubImportModal.tsx`; add an inline `githubRepo` editor (`owner/repo`, `effectiveGithubRepo` from shared) and the `useGithubStatus` disabled reason.
6. **Export and trash**: "Changelog of the done tasks as Markdown" + **Export changelog** → `ExportModal.tsx`; `14 archived tasks · 2 tasks in the trash` + **Show archived** (→ `/list?archived=1`) and **Open trash** (→ `/list?trash=1`). Counts from `useProjects()` (`archivedCount`) and `useTrash()` (`trashCount` in `lib/trash.ts`).

Existing: everything listed; `pages/WebhooksPage.tsx` becomes `components/settings/WebhooksSection.tsx` and the route redirects. Gaps: `pages/project/SettingsPage.tsx`, `components/settings/{SettingsNav,GeneralSection,DodSection,TemplatesSection,MilestonesSection,WebhooksSection,GithubSection,ExportSection}.tsx`, the General form (new; today only `repoUrl` is editable on the project page), the "1 disabled" nav suffix (`webhooks.filter(w => !w.enabled && w.disabledReason).length`), status chip mapping (`lib/webhooks.ts`: `webhookStatus(w)` → `delivering | off | disabled`), the events summary text (`3 events · questions, blocked, done` — map `events[]` to short labels in `lib/webhooks.ts`), scroll-spy for the anchor nav (optional; hash links suffice).

Data: no backend change.

### 3.10 Project list (`A-List.dc.html`) → `/projects/:id/list` (new route, existing view)

Layout: project header (with New task) + tab bar; two columns: tasks section (`flex 3 1 520px`) and **Activity** aside (`flex 1 1 300px`).

Tasks section: row 1 = status segmented control (`All 8 · Todo 3 · In progress 2 · Blocked 1 · Done 2`) on the left, outline pills (`Needs input 2` purple, `Show archived`, `Trash 2`; add `Orphaned N` when any) on the right; row 2 = search (flex 1, "Search tasks  /") · agent select (All agents / Unassigned / names) · "Updated" date from · "to" date to (milestone select when the project has milestones; "Clear filters" when active). List card (white, radius 12px): rows `12px 16px` divided by `#EEF0F3`: `⋮⋮` drag handle (`#B4BAC4`) · title (600; done tasks `#3D4350`) + 220px progress `3 / 5` · chips (`needs input`, `agent idle`, `waiting on 1: …`, `#142`, `DoD checked`) · status chip (`In progress` blue / `Blocked` amber / `Todo` neutral / `Done` green, all 600) · agent (130px: dot + name, or `Unassigned` muted) · time (70px, right). Selected row `inset 3px 0 0 #2456D6`. Footer: shortcuts `j / k select · o open · n new task · Drag a row to reorder` + **Archive done (2)** secondary.

Activity aside: card with coloured-dot rows `<strong>main</strong> completed a subtask on <link>` + time; "Earlier activity" link at the bottom.

Interactions: all existing (filters in the URL, drag reorder when unfiltered, j/k/o/n, `/`, archive done, trash view replaces the list when `?trash=1`).

Existing: `ProjectPage.tsx` list mode, `TaskFilterBar.tsx` (status tabs, Orphaned / Needs input / Show archived / Trash toggles, search, agent, milestone, dates, Clear), `TaskCard.tsx` (non-compact), `SortableList.tsx` / `DragHandle`, `TrashList.tsx`, `ActivityTimeline.tsx`, `useProjectActivity` (hard-coded `limit=50`).

Gaps: `pages/project/ListPage.tsx`; `TaskCard` `variant="row"` (single-line grid, chips inline, agent column, no delete `x`; the delete action moves to the task page) — or a new `components/TaskRow.tsx` sharing the chip logic (`components/TaskChips.tsx` extracted from `TaskCard`); `TaskFilterBar` restyle (segmented + outline pills + inputs; `hideStatus` no longer needed); activity dot tones (shared with the task page); "Earlier activity" → add a `limit` argument to `useProjectActivity(projectId, limit)` and grow it client-side (the route accepts `?limit=`), or link to the Timeline tab.

Data: no backend change.

### 3.11 Notes + Messages (`A-Notes.dc.html`) → `/projects/:id/notes` (new tab)

Layout: project header + tab bar; two cards: **Project notes** (`flex 3 1 480px`) and **Messages** (`flex 2 1 340px`).

Project notes card: heading + hint "Agents read these when they register. Keep the key rules at the top."; buttons **Raw Markdown** (secondary toggle) and **Edit** (primary); rendered Markdown (15px prose, h3 15px/700, lists); footer: `v7 · edited by main · 3h ago` and `612 of the first 1,500 characters are shown to agents at registration` (the mock says 2,000; the constant is `PROJECT_NOTES_SHORT_MAX = 1500` in shared — use the constant). Edit mode = textarea + Save / Cancel with the existing 409 conflict handling ("Load latest" / "Overwrite").

Messages card: heading + hint "Agents coordinate here; you can write to them too."; list (oldest first): `<strong>main</strong> to everyone · 1h ago` + text; direct messages `worktree-ui to main`; the human's own messages (`fromAgentId === null`) rendered as "You" in a `#F6F7F9` radius-10 bubble; composer: **To** select (Everyone / agents, non-live agents suffixed "(not live)"), **Message** textarea ("Enter to send, Shift+Enter for a new line"), **Send** primary right-aligned.

Existing: `components/ProjectNotesPanel.tsx` (view / edit / optimistic concurrency, `MarkdownText` + `MarkdownToggle`), `components/MessagesPanel.tsx` (list, scroll-to-newest, recipient ordering live-first, Enter / Shift+Enter, 2000-char counter), `useProjectNotes`, `useSetProjectNotes`, `useProjectMessages`, `usePostMessage`, `useProjectAgents`.

Gaps: `pages/project/NotesPage.tsx`; notes footer meta (`ProjectNotes.version`, `updatedByName`, `updatedAt`; shown-chars line via `shortenProjectNotes(text).text.length` from shared); own-message bubble + "You" label; "(not live)" suffix; card chrome. No backend change.

---

## 4. Cross-cutting notes

- **Tests**: `vitest` runs in the `node` environment only (`packages/web/vitest.config.ts`), no DOM. Existing component tests use `renderToStaticMarkup` (`components/Markdown.test.tsx`); pure helpers are tested directly (`lib/*.test.ts`, `api/invalidate.test.ts`). New tests should follow that: put derivations in `lib/*.ts` and test them; render small presentational components with `renderToStaticMarkup` (wrap in `MemoryRouter` + a `QueryClientProvider` when they use `Link` / queries, or keep them query-free). `pnpm test` runs all packages; `pnpm typecheck` must pass.
- **Keyboard shortcuts**: `lib/shortcuts.ts` `SHORTCUTS` (shown by `ShortcutHelp`) must be updated for the new "where" labels (List / Board / Inbox / Projects) and new keys (Inbox `1-9`, `Ctrl+Enter`).
- **CONTRACT.md**: mentions web routes in "Global overview" (`/overview`), "Session timeline" (`/projects/:projectId/timeline`, "Timeline button / `t`"), "Metrics" ("collapsible Metrics card on the project page"), "Task list filters" (URL params) and the localStorage keys (`awm.view.<id>` is not in the contract; `awm.metrics.open`, `awm.notifications.v1`, `awm.theme` are mentioned in places). Update those sentences in the cleanup task; no API change.
- **README.md** screenshots / feature list mention the List/Board toggle, Webhooks page and Metrics card — adjust in the cleanup task.
- **Accessibility**: keep `role="tablist"` / `aria-selected` on segmented controls, `aria-current` on selected rows, `aria-live` announcements in the board, labels on every input (the mocks use visually-hidden labels).

## 5. Backend: required vs optional

Required: **none**. Every view can be built on the existing REST surface (`/api/projects`, `/api/overview`, `/api/agents`, `/api/projects/:id/questions`, `/api/projects/:id/{tasks,agents,activity,metrics,timeline,messages,notes,templates,milestones,webhooks,trash}`, `/api/tasks/:id`, `/api/questions/:id/{answer,cancel}`, `/api/messages`, `/api/webhooks/*`).

Optional (each small, each needs a `docs/CONTRACT.md` row + a server test; do only if the client-side fan-out proves noisy):

1. `GET /api/questions?status=open|answered|cancelled&limit=` → `QuestionWithContext[]` (`Question` + `projectName`, `taskTitle`, `taskStatus`): one request for the Inbox instead of N (`services/questions.ts` has `listByProject`; add `listAll`). Then `OverviewTask` / Agents can also use it.
2. `OverviewTask.latestQuestion` (id, question, askedByName, createdAt) in `services/overview.ts`: removes the fan-out from the Overview page.
3. `ProjectWithCounts.lastActivityAt` (max `activity.createdAt`) in `services/projects.ts`: exact "active N ago" on project cards.

---

## 6. Task breakdown (12 tasks)

Dependency order: **T1 → T2 → T3**, then **T4-T12 in parallel** (T6 before T7 because both touch `TaskCard`; T9 and T10 are independent), then **T13**. Each task is a self-contained PR; `pnpm test` and `pnpm typecheck` green at every merge.

### T1 — Design tokens, fonts and UI primitives
Introduce the Direction-A palette, typography and radii as CSS variables + Tailwind v4 `@theme inline` tokens with light/dark values, bundle the fonts, and re-point the shared primitives so the rest of the app can migrate incrementally.
Files: `index.css`, `index.html` (theme-color fallbacks), `main.tsx` (font imports), `packages/web/package.json` (`@fontsource-variable/hanken-grotesk`, `@fontsource/jetbrains-mono`), `lib/theme.ts` + `lib/theme.test.ts` (`THEME_COLORS`), `lib/ui.ts`, `lib/format.ts` (`statusClasses`), `lib/metrics.ts` (`METRICS_BAR_CLASSES`), `lib/timeline.ts` (`MARKER_CLASSES`), `components/StatusBadge.tsx`, `LiveDot.tsx` (`emphasis` prop), `ProgressBar.tsx`, `DodChip.tsx` (positive "DoD checked" state), `EmptyState.tsx`, new `components/ui/{Chip,SegmentedControl,OutlinePill,StatusStackBar,Dot,Keycap,StatTile,Eyebrow}.tsx`.
- [ ] Define `:root` / `:root.dark` variables and `@theme inline` colour / font / radius tokens (section 1.6); keep the `dark:` variant working.
- [ ] Bundle the fonts; set `font-sans` / `font-mono` on `body`; verify no FOUT-dependent layout.
- [ ] Rewrite `lib/ui.ts` class strings (secondary / primary / danger / purple / ghost buttons, inputs, card, chip tones, segmented control, outline pill, eyebrow, selected ring) using tokens only.
- [ ] Build the `components/ui/*` primitives with the exact paddings / radii of section 1.5; `StatusStackBar` takes `{todo,in_progress,blocked,done}` counts or ms and a `palette: 'projects' | 'metrics'`.
- [ ] Update `THEME_COLORS` + `index.html` fallbacks; `LiveDot` emphasis variant; `DodChip` positive state.
- DoD: `lib/theme.test.ts` updated; new `components/ui/ui.test.tsx` (renderToStaticMarkup: segmented control marks `aria-selected`, chip tones map to token classes, `StatusStackBar` segment widths sum to 100 %); `lib/metrics.test.ts` / `lib/timeline.test.ts` still pass; `pnpm test`, `pnpm typecheck`, `pnpm build` green; both themes checked manually in `pnpm dev`.

### T2 — App shell: sidebar, routes, project layout with tabs
Replace the top header with the sidebar shell and introduce the nested project layout and all new routes (placeholders for views not yet built), so view tasks can land independently.
Files: `App.tsx`, `components/Layout.tsx` (delete), new `components/shell/{AppShell,Sidebar,MobileTopBar,ProjectLayout,ProjectHeader,ProjectTabs,TabBarSlot}.tsx`, `api/queries.ts` (`useAgents()`), `hooks/useInboxCount.ts` (sum of `openQuestions`), `lib/nav.ts` (+ test: active-tab resolution from the pathname, inbox count, live count), `lib/shortcuts.ts` (`SHORTCUTS` "where" labels), `pages/ProjectPage.tsx` (temporarily mounted at both `/projects/:id` (board) and `/list` with the view forced by the route; `useProjectView.ts` deleted), `pages/WebhooksPage.tsx` (redirect route only), `pages/TimelinePage.tsx` (mounted inside `ProjectLayout`).
- [ ] Sidebar per section 2.1 (brand, Inbox badge, Overview, Agents "N live", Projects group with purple dots and "+ New project", Live-updates footer with the theme / notifications / shortcuts controls).
- [ ] Routes per section 2.4 incl. `/inbox`, `/agents`, `/projects/:id/{list,metrics,notes,settings}` placeholders and the `/webhooks` → `settings#webhooks` redirect.
- [ ] `ProjectLayout`: header (title, mono path · repo line, agent presence group, New task) + tab bar with a right-slot mechanism (`TabBarSlot` portal or `useOutletContext`), `<Outlet/>`.
- [ ] Mobile top bar + collapsible nav; `max-w-6xl` centering removed in favour of the sidebar layout.
- [ ] Remove `useProjectView` / `ViewToggle`; route decides list vs board.
- DoD: `lib/nav.test.ts` (tab resolution incl. `/projects/x/tasks/y` → no tab, `/projects/x/webhooks` redirect target); `components/shell/sidebar.test.tsx` (renderToStaticMarkup with MemoryRouter: badge hidden at 0, purple dot when `openQuestions > 0`); all existing tests pass; manual check of every old URL.

### T3 — Cross-project data hooks and pure helpers
Provide the shared client-side joins used by Inbox, Overview, Agents and Projects without backend changes.
Files: `api/queries.ts` (`useQuestionsAcross(status)` via `useQueries` over `useProjects()` filtered by `openQuestions > 0` for `open`, all projects otherwise; `useAgents()` if not done in T2), `api/keys.ts` (no new keys needed; document the fan-out key reuse), new `lib/inbox.ts` (`composeAnswer`, `sortQuestions`, `latestNoteParagraph`, `selectNext`, `questionsByTask`, `questionsByAgent`), new `lib/agents.ts` (`agentRowState`, `sessionDuration`, `filterCounts`, `groupByProject`, `lastActiveAt(project, agents)`), `api/invalidate.test.ts` (confirm `question.changed` / `agent.changed` invalidations cover the fan-out keys).
- [ ] `useQuestionsAcross('open' | 'answered')` returning `{data: QuestionWithProject[], isPending, error}` (adds `projectName` from `useProjects`).
- [ ] `lib/inbox.ts` helpers with tests (answer composition with / without note, ordering newest-first, next-selection wrap-around, note paragraph extraction).
- [ ] `lib/agents.ts` helpers with tests (`waiting` beats `idle`, `stale` from `staleAt`, session duration / `ended`, counts per filter).
- [ ] Short JSDoc on each hook stating the SSE events that refresh it.
- DoD: `lib/inbox.test.ts`, `lib/agents.test.ts` added; `pnpm test`, `pnpm typecheck` green. No UI change.

### T4 — Projects page
Restyle `/` per section 3.2.
Files: `pages/ProjectsPage.tsx`, new `components/projects/{ProjectCard,NewProjectCard,ShortcutsFooter}.tsx`, `lib/agents.ts` (`agentsLine(agents, now)` → `"main, worktree-ui live"` / `"docs-writer idle"` / `"No agents connected"`, with test).
- [ ] Header subline `N projects · N agents live · N questions waiting`.
- [ ] Card: title + "N waiting" chip, mono path, description, `StatusStackBar` (projects palette), counts row + archived, footer agents line + "active N ago".
- [ ] Dashed "New project" card and the shortcuts footer; keep j/k/Enter/n and the selected ring.
- [ ] Grid `minmax(340px,1fr)`; empty state when there are no projects.
- DoD: `lib/agents.test.ts` extended (`agentsLine`, `lastActiveAt`); `components/projects/ProjectCard.test.tsx` (static markup: chip hidden at 0 waiting, archived shown); tests + typecheck green.

### T5 — Overview page
Restyle `/overview` per section 3.3 using rows, stat tiles and the agents aside.
Files: `pages/OverviewPage.tsx`, new `components/overview/{StatTiles,TaskRowList,TaskRow,AgentsAside}.tsx`, `lib/overview.ts` (+ test: `agentLine(agent, task, question, now)` → "Waiting on your answer" / "Idle 38m · title" / title; tile counts).
- [ ] Four stat tiles with links / anchors.
- [ ] Needs input rows with the quoted question (from `useQuestionsAcross('open')` indexed by task) and the "Answer" ghost button → `/inbox?question=<id>`.
- [ ] Blocked rows with `agent idle` chip; In progress rows with a 140px progress bar.
- [ ] Agents aside with the "All agents" link; keep the "fade idle agents without a task" rule.
- DoD: `lib/overview.test.ts`; tests + typecheck green; "All quiet" empty state preserved.

### T6 — Board tab (project kanban) + TaskCard board variant
Build `pages/project/BoardPage.tsx` from `ProjectPage.tsx` per section 3.1; extract the shared task-list hook.
Files: `pages/ProjectPage.tsx` → split into `pages/project/BoardPage.tsx` and `hooks/useProjectTasks.ts` (filters from URL, counts, taskIndex, selection, hotkeys) + `components/NewTaskForm.tsx` (moved out), new `components/QuestionsBanner.tsx`, `components/TaskChips.tsx` (chip logic extracted from `TaskCard`), `components/TaskCard.tsx` (`variant: 'board' | 'row' | 'card'`), `components/KanbanColumn.tsx`, `KanbanBoard.tsx`, `components/BoardFilters.tsx` (search + "Agent: all" menu + "More filters" disclosure wrapping the rest of `TaskFilterBar`).
- [ ] `useProjectTasks` hook shared by Board and List (T7 consumes it).
- [ ] Column header redesign (colour square, count, "Archive N" link on Done) and transparent columns.
- [ ] Board card variant per the mock (chips row, progress, footer agent + time, selected ring, no delete button).
- [ ] Single-line questions banner with "Answer in Inbox".
- [ ] Search + agent filter in the tab-bar right slot; `/` and `n` hotkeys retained.
- DoD: `lib/board.test.ts` (add if missing: `groupByStatus` order), `components/TaskChips.test.tsx` (static markup: `needs input`, `agent idle`, `waiting on`, `DoD checked` appear under the right conditions); drag-and-drop smoke-tested manually in `pnpm dev`; tests + typecheck green.

### T7 — List tab + task rows + activity aside (depends on T6)
Build `pages/project/ListPage.tsx` per section 3.10.
Files: `pages/project/ListPage.tsx`, `components/TaskCard.tsx` (`variant="row"`) or new `components/TaskRow.tsx`, `components/TaskFilterBar.tsx` (segmented status control, outline pills, inputs), `components/ActivityTimeline.tsx` (dot tone + `linkTasks` row style), new `lib/activityTone.ts` (+ test: `question.asked` → purple, `task.status_changed` to done → green, to blocked → amber, claim / subtask → blue, else neutral), `api/queries.ts` (`useProjectActivity(projectId, limit = 50)`), `components/TrashList.tsx` (chrome only).
- [ ] Filter rows per the mock; `Clear filters` and milestone select preserved; Trash view toggle.
- [ ] Row layout with drag handle, progress, chips, status chip, agent column, time; selected inset.
- [ ] Footer shortcuts + "Archive done (N)".
- [ ] Activity aside with tones and "Earlier activity" (grows `limit`).
- DoD: `lib/activityTone.test.ts`; `lib/taskFilters.test.ts` unchanged and green; tests + typecheck green.

### T8 — Task page
Rearrange `pages/TaskPage.tsx` per section 3.6.
Files: `pages/TaskPage.tsx`, new `components/Breadcrumb.tsx`, `components/task/{PropertyCard,SubtaskList,FilesTable,NotesSection,HandoffDodSection,FooterActions,ActivityCard}.tsx`, `components/SubtaskRow.tsx` (checkbox variant), `components/LinkList.tsx` (table variant), `components/QuestionPrompt.tsx` (`variant="card"`), `lib/activityTone.ts` (shared with T7; whichever lands first creates it).
- [ ] Breadcrumb + 26px title + description; inline editing kept.
- [ ] Question card with option buttons + inline input + purple Send; Dismiss as a text link; `?focus=question`.
- [ ] Subtasks list with checkbox rows, in-progress highlight, commit link, "Add a subtask" row; reorder kept.
- [ ] Files and commits table; Notes header links (History · N versions, Edit) + append input; merged Handoff / DoD section with the dashed empty state.
- [ ] Property card (status select, assignee + unassign, blocked by + add dependency, blocks, milestone, GitHub issue / create / unlink, updated); footer Archive / Move to trash; deleted / orphaned banners kept.
- DoD: `components/task/PropertyCard.test.tsx` (static markup: unassign only when assigned, archive disabled unless done); `lib/noteHistory.test.ts` / `lib/trash.test.ts` green; manual check of every mutation; tests + typecheck green.

### T9 — Timeline and Metrics tabs
Move the timeline into the tab layout and turn the metrics panel into a page (sections 3.7, 3.8).
Files: `pages/TimelinePage.tsx`, `components/timeline/TimelineChart.tsx`, new `components/timeline/{LaneLabel,SessionPanel}.tsx`, `lib/timeline.ts` + `lib/timeline.test.ts` (`TIMELINE_RANGES` → 6h / 24h / 7d / 30d, `laneSummary(lane)`), new `pages/project/MetricsPage.tsx`, `components/metrics/{StatTile,TimeInStatusCard,TaskStatusRow,AgentsCard}.tsx`, `components/ProjectMetricsPanel.tsx` (delete), `lib/metrics.ts` + `lib/metrics.test.ts` (`sortByTotal`, `totalMs`, `sharesText`, `topN`).
- [ ] Range controls rendered in the tab-bar right slot; hotkeys `1-4` / range ids updated.
- [ ] Lane labels with dot + `N sessions · total`; bar / marker / glow styling; selected-session panel below the chart; legend line.
- [ ] Metrics stat tiles, Time-in-status card (totals bar with percentages, top-5 longest-first + Show all, proportional bars, subtask disclosure), Agents card.
- [ ] Retire `awm.metrics.open`.
- DoD: `lib/timeline.test.ts` and `lib/metrics.test.ts` extended; tests + typecheck green; 30d timeline request stays under the server's 31-day cap.

### T10 — Notes tab
Build `pages/project/NotesPage.tsx` per section 3.11.
Files: `pages/project/NotesPage.tsx`, `components/ProjectNotesPanel.tsx` (card chrome, header buttons, footer meta), `components/MessagesPanel.tsx` (own-message bubble, "You", "(not live)" suffix, labelled To / Message fields), new `lib/notes.ts` (+ test: `notesMeta(notes)` → `"v7 · edited by main · 3h ago"`, `shownCharsLine(text)` using `shortenProjectNotes` / `PROJECT_NOTES_SHORT_MAX`).
- [ ] Notes card with Raw Markdown / Edit, prose typography, footer lines; conflict flow unchanged.
- [ ] Messages card list + composer per the mock; Enter / Shift+Enter kept; counter kept.
- [ ] Two-column responsive layout.
- DoD: `lib/notes.test.ts`; tests + typecheck green.

### T11 — Settings tab (General, DoD, Templates, Milestones, Webhooks, GitHub, Export and trash)
Build `pages/project/SettingsPage.tsx` per section 3.9 and retire the standalone Webhooks page and the modals' launch buttons from the project header.
Files: `pages/project/SettingsPage.tsx`, new `components/settings/{SettingsNav,GeneralSection,DodSection,TemplatesSection,MilestonesSection,WebhooksSection,GithubSection,ExportSection}.tsx`, `pages/WebhooksPage.tsx` (delete; `WebhookRow` → `components/settings/WebhookCard.tsx`), `components/DefinitionOfDoneCard.tsx` (becomes the DoD section body), `components/TemplatesModal.tsx` / `MilestonesModal.tsx` (reused as modals opened from their sections, or inlined), `lib/webhooks.ts` + `lib/webhooks.test.ts` (`webhookStatus`, `eventsSummary`, `disabledCount`), `App.tsx` (redirect already in T2).
- [ ] General form → `PATCH /api/projects/:id` (name, rootPath, repoUrl, description); inline 400 errors; dirty-state Save.
- [ ] DoD, Templates, Milestones sections reusing the existing editors / 409 handling.
- [ ] Webhooks section: cards with status chips, disabled card variant with recent deliveries, Add / Edit (WebhookForm modal), Send test, Deliveries (DeliveryLog), Delete, Re-enable.
- [ ] GitHub section (`githubRepo` editor + Import issues → GithubImportModal + disabled reason); Export and trash section with counts and links to `/list?archived=1` / `/list?trash=1`.
- [ ] Anchor nav with the red "N disabled" suffix.
- DoD: `lib/webhooks.test.ts` extended; `components/settings/GeneralSection.test.tsx` (static markup: Save disabled when clean); tests + typecheck green; `/projects/:id/webhooks` redirect verified.

### T12 — Inbox and Agents views (depends on T3)
Build the two new global pages per sections 3.4 and 3.5.
Files: `pages/InboxPage.tsx`, `components/inbox/{QuestionList,QuestionListRow,QuestionDetail,OptionButtons,TaskSummaryCards,ShortcutsFooter}.tsx`, `pages/AgentsPage.tsx`, `components/agents/{AgentsTable,AgentRow,OrphanedBanner,StateFilter}.tsx`, `hooks/useHotkeys.ts` (digit handling guarded by `isTypingTarget`), `lib/shortcuts.ts` (`SHORTCUTS` entries for the Inbox).
- [ ] Inbox list pane (Open / Answered tabs, rows with meta, selected inset, j/k, `?question=` / `?project=` deep links).
- [ ] Inbox detail pane (breadcrumb + status chip + Open task, asker line, question, option buttons with keycaps + `1-9`, note textarea, Send answer / Skip for now / Dismiss, Ctrl+Enter, subtasks + latest note cards from `useTask`).
- [ ] Answered tab read-only with the answer; empty states ("Nothing waiting for you").
- [ ] Agents page (segmented filter with counts, orphaned banner + Unassign, table with states / current task / session / last seen, explanatory paragraph).
- DoD: `lib/inbox.test.ts` / `lib/agents.test.ts` from T3 cover the logic; `components/inbox/OptionButtons.test.tsx` (static markup: selected option has `aria-pressed`); tests + typecheck green; verify an answer round-trip with an MCP `ask_human` in `pnpm dev`.

### T13 — Cleanup, docs and final verification (after all others)
Remove dead code, update docs and run the full verification.
Files: delete `components/Layout.tsx`, `hooks/useProjectView.ts`, `components/ProjectMetricsPanel.tsx`, `pages/WebhooksPage.tsx`, `pages/ProjectPage.tsx` (if fully split); `lib/shortcuts.ts` final `SHORTCUTS`; `components/ShortcutHelp.tsx`; `docs/CONTRACT.md` (web-route sentences in "Global overview", "Metrics", "Session timeline", localStorage keys), `README.md` (UI section), `packages/web/public/manifest.webmanifest` (`theme_color` / `background_color` to the new canvas colours).
- [ ] Grep for leftover `slate-` / `zinc-` palette classes and migrate stragglers to tokens; grep for `dark:` twins that are now redundant.
- [ ] `pnpm lint` (if present), `pnpm test`, `pnpm typecheck`, `pnpm build`; bundle-size sanity check of the route chunks.
- [ ] Walk every route in light and dark, at 1440px and 390px wide; keyboard-only pass (tabs, segmented controls, j/k, `?` help).
- [ ] Update docs and the manifest; note the retired localStorage keys.
- DoD: all packages' tests green; docs updated in the same PR; no references to deleted modules.

## Status

Implemented 2026-10-08 on `feature/ui-redesign-a` (no server / shared / protocol change). Commits: T1 a97d051 0d19498 (tokens, fonts, `components/ui/*`), T2 e3e073b (shell, routes, project tabs), T3 5c675f6 (cross-project hooks + pure helpers), T4 094dd5f (Projects), T5 37cc0f2 (Overview), T6 6799971 (Board), T7 0c91540 (List), T8 90b8b92 (Task page), T9 c075b56 (Timeline + Metrics tabs), T10 df263b9 (Notes), T11 7b465ef (Settings), T12 355c393 (Inbox + Agents), T13 eb66468 a26fe08 (+ this docs commit and the verification fixes that follow it). Retired browser-local keys: `awm.view.<projectId>` (List / Board toggle; the route decides) and `awm.metrics.open` (Metrics card; now a tab); `awm.theme`, `awm.markdownRaw`, `awm.notifications.v1` are kept. Deleted modules: `components/Layout.tsx`, `hooks/useProjectView.ts`, `components/ProjectMetricsPanel.tsx`, `pages/WebhooksPage.tsx`, `pages/ProjectPage.tsx`, `components/{TemplatesModal,MilestonesModal,RepoUrlEditor}.tsx` (the forms live in `components/settings/{TemplateForm,MilestoneForm}.tsx`). `/webhooks` and `/projects/:id/webhooks` redirect (to `/` and the Settings tab's `#webhooks`). The optional backend items of section 5 were not needed.

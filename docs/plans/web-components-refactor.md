# Web components refactor: shadcn/ui, one folder per component, dedupe (WCR)

Status: **implemented** (WCR-2 … WCR-11, 2026-10-08; summary in section 15). Integration branch: `refactor/web-components` (from `main` @ d842265, `main` @ 7c86a73 merged in WCR-11). One PR to `main` (WCR-11).
Keyboard shortcuts (`useHotkeys`, `lib/shortcuts.ts`, `ShortcutHelp`, `ShortcutsFooter`, `Keycap size="md"`) were removed on
2026-10-12 (task `7mSBX79gGyKk`); sections that mention them describe the state at the time.
AWM: parent task `NBTnV952C2xO`, spec task `vWzXTf4akyx1`, baseline screenshots `apgdjaInXOwX` (WCR-0).

All paths are relative to `packages/web/` unless they start with `docs/`, `packages/` or the repo root. "Today" means the
code on `main` @ d842265. The binding user decisions are in section 1.1; everything else in this document is a decision
made by this spec and may be revisited by the orchestrator (section 14 lists the questions that need the user).

---

## 0. Summary

- Adopt shadcn/ui (Radix + cva + clsx + tailwind-merge; sources copied into the repo) for Button, Input, Textarea,
  Label, Card, Badge, Dialog, AlertDialog, Sheet, Select, Tabs, Toggle, ToggleGroup, Tooltip. Every copied component
  is restyled with the existing `--awm-*` utilities; visuals stay 1:1.
- Every component lives in `src/components/<domain>/<Name>/<Name>.tsx` with `index.ts`, its test and its private
  helpers. The ~45 files at `src/components/` root move into domains. Pages get folders too; `TaskPage` is split.
- `src/api/queries.ts` (969 lines) is split by domain into `src/api/queries/*.ts` behind an `index.ts` barrel.
- `@/` import alias (tsconfig + vite + vitest). No `../` imports remain in `src/components` and `src/pages`.
- One source for formatters (`src/lib/format/`), status styling (`src/lib/status.ts`), tones (`src/lib/tones.ts`),
  hrefs (`src/lib/hrefs.ts`), API error text (`src/lib/errors.ts`).
- ~30 dedupe items (section 9), dead code removed, `useHotkeys` / clipboard fixed for Radix portals (section 11).
- 10 work packages WCR-2 … WCR-11 (section 13): foundation → (restructure ‖ queries split) → primitives →
  5 parallel domain packages → cleanup + visual check + PR.

---

## 1. Decisions

### 1.1 Binding (from the user)

1. shadcn/ui replaces the hand-written primitives: `Modal` (native `<dialog>`) → Dialog; `ConfirmDialog` /
   `window.confirm` → AlertDialog; the class strings of `src/lib/ui.ts` → Button / Input / Textarea / Label / Card with
   cva variants; SegmentedControl / ProjectTabs / SettingsNav → Tabs / ToggleGroup where it fits; Chip / StatusBadge →
   Badge variants; all native `<select>` → shadcn Select; `title=` tooltips → shadcn Tooltip (TooltipProvider at the
   app root). Other shadcn components only where they remove hand-written code.
2. Visuals 1:1 with today's UI (light and dark). No drift.
3. Domain folders stay; every component in its own folder (`Name/Name.tsx`, `Name/Name.test.tsx`, local hooks /
   helpers, `Name/index.ts`). Root components are assigned to a domain (or `ui/` / `common/`). Same for pages.
4. Scope: `src/components`, `src/pages`, split `src/api/queries.ts`, `@/` alias, consolidate formatters and status
   colour maps.
5. Dedupe the listed hotspots and delete dead code after verifying it has no importers.
6. Tests stay on `renderToStaticMarkup` in the node environment (no jsdom, no testing-library). Tests move with their
   components; multi-component test files are split per component. Coverage is never deleted without a replacement.
7. Delivery: integration branch `refactor/web-components`; subagents work in their own worktrees branched from it and
   merge back; one PR to `main`. `pnpm typecheck` and `pnpm test` stay green after every work package.

### 1.2 Derived decisions (this spec)

| # | Decision | Why |
|---|---|---|
| D-1 | **No shadcn CSS-variable layer.** shadcn sources are restyled directly with the existing AWM utilities (`bg-surface`, `border-line-input`, `text-muted`, `rounded-ctl`, `ring-accent` …). `index.css` keeps `--awm-*` + `@theme inline` unchanged. | AWM already owns `--color-accent` (blue, "in progress") and `--color-muted` (muted *text*). shadcn uses `bg-accent` for a grey hover and `bg-muted` for a grey surface. Mapping shadcn's layer on top would make the same class mean two things, and 1:1 visuals require the exact class strings of `lib/ui.ts` anyway. A guard test (section 10.4) forbids shadcn token classes in `src/components/ui`. |
| D-2 | Radix via the unified **`radix-ui`** package, not the individual `@radix-ui/react-*` packages. | One dependency, tree-shaken per primitive, what current shadcn sources import (`import { Dialog as DialogPrimitive } from 'radix-ui'`). |
| D-3 | **No animations** (`tw-animate-css` not added; `animate-in` / `fade-in` / `zoom-in` / `slide-in` classes are stripped from copied sources). | The native `<dialog>` today opens without animation (1:1). |
| D-4 | **No `lucide-react`.** The few glyphs (select chevron and check, bell, menu) live in one `ui/Icon` component with inline SVG paths (the bell and menu SVGs already exist inline today). | Avoids a fast-moving dependency for four icons; the app already uses inline SVG. |
| D-5 | Old primitive APIs survive as **transitional shims** during the domain phase: `ui/Modal` (props unchanged, implemented on Dialog), `ui/Chip` (on Badge), `ui/OutlinePill` (on Toggle), `SegmentedControl` keeps its props (now on Tabs), `lib/ui.ts` strings stay importable. WCR-11 deletes the shims. | Lets WCR-5 switch the whole app to Radix at once without touching domain files, and lets the five domain packages run in parallel with disjoint files. |
| D-6 | `ProjectTabs` and `SettingsNav` stay **link navigation** (react-router `Link`s) styled with cva from `ui/Tabs` (`tabsTriggerVariants({ variant: 'underline' })`) and `ui/NavItem` (`navItemVariants`). Radix Tabs is used only for the in-page `SegmentedControl`. | Radix Tabs triggers are buttons that expect tab panels; routing tabs are links (`aria-current="page"`). ProjectTabs keeps today's `role="tablist"` / `aria-selected` markup (tested). |
| D-7 | `OutlinePill`, the Markdown Rendered / Raw switch, the "Raw Markdown" header button and the webhook "Only status changes to" chips become **Toggle / ToggleGroup**. Inbox `OptionButtons` stays hand-written (keycaps, unpick, digit hotkeys; ToggleGroup would change `aria-pressed` to radio semantics the tests rely on). | "where it fits". |
| D-8 | The mobile navigation sheet in `AppShell` becomes **Sheet** (Dialog-based, `side="left"`). It removes the hand-written overlay button and Escape listener. `<details>` disclosures (QuestionHistory, "More filters") stay native. | Removes code; Collapsible would not. |
| D-9 | Native checkboxes, radios and `type="date"` inputs **stay native** (styled with `Input` where they are text-like today). | No hand-written code to remove; a shadcn Checkbox / DatePicker would change visuals and add `react-day-picker`. |
| D-10 | The **multi-select** "Blocked by" of `NewTaskForm` (`<select multiple>`) becomes `ui/MultiSelect`: a trigger with the `input` Select look showing a summary ("2 tasks") or the placeholder, opening a **Popover** with a scrollable list of native checkboxes. **User decision Q-1 (2026-10-08)**, replacing the always-visible CheckboxList proposed here first. | shadcn Select has no multiple mode. |
| D-11 | `ConfirmDialog` stays as a **common component on AlertDialog** with an optional `mutation` prop (pending / error / reset). Radix AlertDialog does not close on a backdrop click (Esc and Cancel still close). **Accepted by the user (Q-2, 2026-10-08).** | AlertDialog is the binding choice; the backdrop difference is inherent. |
| D-12 | Tooltips: one wrapper **`Tip`** (`ui/Tooltip`) used for every former `title=`. String tooltips also render `data-tip="<text>"` on the trigger so static-markup tests can assert them. Elements that had a `title` as their *accessible name* (dots, the stacked status bar, icon-only buttons) get an explicit `aria-label` (and `role="img"` for non-interactive dots / bars). | Radix tooltip content is portalled and never in static markup. |
| D-13 | Every displayed relative time renders through **`RelativeTime`** (`<time dateTime>` + absolute-time tooltip). Today 7 places do this by hand; the others gain a hover tooltip (no layout change). | One component instead of 6+ copies; consistent behaviour. |
| D-14 | `@/` alias for everything under `src/`. Inside a component folder use `./x`. Across folders always `@/components/<domain>/<Name>` (the folder index), never the old `components/ui/index.ts` barrel (deleted) and never `../`. No `.js` suffix (web uses `moduleResolution: Bundler`; the repo's `.js` rule applies to the Node packages). | Readable imports, no path breakage on moves, route chunks stay lean. |
| D-15 | Shared hooks stay flat in `src/hooks/`. Shared pure helpers live in **domain folders** under `src/lib/` (`activity/ agents/ browser/ common/ format/ inbox/ links/ nav/ notes/ projects/ tasks/`, module + test side by side, imported as `@/lib/<folder>/<module>`); only `src/lib/utils.ts` (`cn()`, the shadcn `utils` alias) stays at the root. `src/noLegacy.test.ts` rejects new loose files. Folder-per-component applies to `.tsx` components only. | Scope of the user decision; `src/lib` was regrouped from a flat folder on 2026-10-12 (task `InJEu7d6M4iy`). |
| D-16 | Private subcomponents used by exactly one component may live as extra files in that component's folder (`TrashList/TrashTaskRow.tsx`) and are not re-exported from its `index.ts`. Anything exported, tested on its own, or used by two components gets its own folder. | Keeps "every component in its own folder" meaningful without 40 one-line folders. |
| D-17 | `src/test/renderStatic.tsx` wraps `QueryClientProvider` (seedable), `MemoryRouter` (optional route) and `TooltipProvider`. Tests rendering anything with a `Tip` use it. | Radix Tooltip throws outside a provider; also dedupes the QueryClient/MemoryRouter setup repeated in 9 test files. |

---

## 2. shadcn/ui setup (owned by WCR-2 and WCR-5)

### 2.1 Dependencies (`packages/web/package.json`, WCR-2)

Pinned to versions released at least two weeks before 2026-10-08 that declare React 19 support:

| Package | Version | Note |
|---|---|---|
| `radix-ui` | `1.6.7` | peer `react` / `react-dom` `^19.0`. 1.7.0 is three days old: do not take it in this refactor. |
| `class-variance-authority` | `0.7.1` | |
| `clsx` | `2.1.1` | |
| `tailwind-merge` | `3.7.0` | v3 = Tailwind v4 class model. |

Dev: none. The shadcn CLI is optional (`pnpm dlx shadcn@4 add …` only to fetch sources into a scratch folder); sources
can equally be copied from the new-york-v4 registry. Existing: `tailwindcss` 4.3.3, `react` 19.3.0, `vite` 7.3,
`vitest` 4.1.

### 2.2 `components.json` (repo `packages/web/components.json`, WCR-2)

```json
{
  "$schema": "https://ui.shadcn.com/schema.json",
  "style": "new-york",
  "rsc": false,
  "tsx": true,
  "tailwind": { "config": "", "css": "src/index.css", "baseColor": "neutral", "cssVariables": false },
  "aliases": { "components": "@/components", "ui": "@/components/ui", "utils": "@/lib/utils", "lib": "@/lib", "hooks": "@/hooks" },
  "iconLibrary": "none"
}
```

The CLI writes `ui/dialog.tsx` style flat files; generated files are **always** moved to `ui/<Name>/<Name>.tsx`,
renamed to PascalCase and restyled (section 2.5). `cssVariables: false` documents D-1.

### 2.3 Alias (WCR-2)

- `tsconfig.json`: `"paths": { "@/*": ["./src/*"] }` (no `baseUrl` needed with `moduleResolution: Bundler`).
- `vite.config.ts` and `vitest.config.ts` (separate files today): `resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } }`.
  Prefer making `vitest.config.ts` `mergeConfig(viteConfig, defineTest(...))` only if it keeps the node environment;
  otherwise duplicate the alias line.

### 2.4 `cn()` (`src/lib/utils.ts`, WCR-2)

```ts
import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/** tailwind-merge that knows the AWM radius tokens (`rounded-card|board|ctl|seg|key`, index.css @theme). */
const twMerge = extendTailwindMerge({ extend: { theme: { radius: ['card', 'board', 'ctl', 'seg', 'key'] } } });

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
```

`src/lib/utils.test.ts` asserts: `cn('rounded-ctl', 'rounded-board') === 'rounded-board'`;
`cn('text-muted', 'text-fg')` keeps only `text-fg`; `cn('text-[13px]', 'text-xs')` keeps `text-xs`;
`cn('px-3 py-[7px]', 'px-2 py-0.5')` keeps `px-2 py-0.5`; `cn('bg-chip', 'bg-accent-chip')` keeps `bg-accent-chip`;
`cn('text-xs', 'text-red-text')` keeps both (size vs colour). If any colour case fails, extend `theme.color` with the
AWM colour names from index.css.

### 2.5 Restyling rule for copied sources

Replace every shadcn token class; never leave one behind (guard test 10.4):

| shadcn class | AWM replacement |
|---|---|
| `bg-background` (dialog / popover body) | `bg-surface` |
| `text-foreground`, `text-popover-foreground`, `text-accent-foreground` | `text-fg` |
| `text-muted-foreground` | `text-muted` |
| `bg-popover` | `bg-surface` |
| `border`, `border-input` | `border border-line` (containers) / `border-line-input` (controls) |
| `bg-accent` (hover / highlighted item), `focus:bg-accent` | `bg-bg` (`data-[highlighted]:bg-bg`) — **never** keep `bg-accent`, it is AWM blue |
| `bg-muted` | `bg-surface-muted` |
| `bg-primary`, `text-primary-foreground` | `bg-primary-btn`, `text-primary-btn-fg` |
| `bg-destructive …` | the AWM danger outline (`border-red-button bg-surface text-red-text hover:bg-red-bg`) |
| `ring-ring`, `ring-offset-*`, `focus-visible:ring-[3px]` | `focus-visible:ring-2 focus-visible:ring-accent` |
| `rounded-md` / `rounded-lg` / `rounded-sm` | `rounded-ctl` / `rounded-card` / `rounded-seg` |
| `shadow-lg` (dialog) | `shadow-xl` (today's Modal) |
| `data-[state=open]:animate-in …` | removed (D-3) |

Portals render into `document.body`; the `.dark` class sits on `<html>`, so portalled content follows the theme
without extra work. Overlays and popper content use `z-50` (the mobile top bar is `z-30`).

### 2.6 Where shadcn components live

`src/components/ui/<Name>/<Name>.tsx` + `index.ts` (+ `<Name>.test.tsx`). One folder per shadcn component family
(`ui/Dialog/` exports `Dialog`, `DialogTrigger`, `DialogContent`, `DialogClose`, …). cva variant functions are exported
next to the component (`buttonVariants`, `badgeVariants`, …) so links and other elements can reuse the look.

---

## 3. Conventions (all work packages)

- Folder = component: `Name/Name.tsx`, `Name/index.ts` (`export { Name, type NameProps } from './Name';` plus any
  public helpers), `Name/Name.test.tsx` when tested, private files per D-16. Folder and file names are PascalCase;
  non-component modules camelCase (`TaskChips/waitingOn.ts`).
- Domain-shared non-component modules (hooks / helpers used by several components of one domain) live at the domain
  root as camelCase files, e.g. `components/questions/useQuestionActions.ts`.
- Imports: D-14. Type-only imports stay `import type`.
- Exported props interfaces are named `<Name>Props`.
- Never pass `className={btn}`-style strings after a package is migrated: use the primitive or its `*Variants()`
  function. `cn()` for every conditional class join (no template-literal joins with `''` branches).
- Every `<button>` rendered through `Button` gets `type="button"` by default (`Button` sets it unless `type` is given).
- No user-visible copy changes unless listed in this spec.

---

## 4. Target tree

```
src/
  App.tsx                      # lazy routes from '@/pages/...', TooltipProvider
  main.tsx  index.css
  api/
    client.ts  keys.ts  invalidate.ts (+ invalidate.test.ts, invalidateBatcher.test.ts)
    queries/
      index.ts                 # re-exports every public hook / type (consumers import '@/api/queries')
      invalidation.ts          # invalidateTask, invalidateSubtask, invalidateTemplates, invalidateMilestones,
                               # invalidateQuestion, invalidateWebhooks (not re-exported)
      projects.ts  tasks.ts  subtasks.ts  notes.ts  links.ts  activity.ts  agents.ts  overview.ts
      metrics.ts  timeline.ts  changelog.ts  messages.ts  questions.ts  milestones.ts  templates.ts
      webhooks.ts  github.ts
  components/
    ui/          Badge Button Card Chip* Dialog Dot Eyebrow Icon Input Keycap Label Modal* MultiSelect NavItem
                 OutlinePill* Popover ProgressBar SegmentedControl Select Sheet StatTile StatusStackBar Tabs
                 Textarea Toggle ToggleGroup Tooltip AlertDialog  (* = transitional shim, deleted in WCR-11)
    common/      AgentDot Breadcrumb ConfirmDialog DragHandle EmptyState EntityListSection FormField InlineText
                 LiveDot Loading Markdown MarkdownText MarkdownToggle MutationError NamedEntityForm NameField
                 PageHeader RelativeTime SectionCard ShortcutsFooter SortableList StatusBadge
    activity/    ActivityTimeline ProjectActivityPanel
    agents/      AgentRow AgentsTable OrphanedBanner StateFilter
    board/       BoardFilters KanbanBoard KanbanColumn KanbanItem
    github/      GithubImportModal RepoForm   + useFreshGithubStatus.ts
    inbox/       OptionButtons QuestionDetail QuestionList QuestionListRow TaskSummaryCards
    metrics/     AgentsCard MetricsTiles TaskStatusRow TimeInStatusCard
    milestones/  MilestoneForm MilestonesPanel
    notes/       MessageItem MessagesPanel NotesConflictAlert ProjectNotesPanel
    overview/    AgentsAside OverviewTaskList OverviewTaskRow StatTiles
    projects/    NewProjectCard NewProjectForm ProjectCard
    questions/   DismissQuestionDialog QuestionCard QuestionHistory QuestionsBanner   + useQuestionActions.ts
    settings/    DeliveryLog DodSection ExportModal ExportSection GeneralSection GithubSection SettingsNav
                 TemplateForm TemplatesSection WebhookCard WebhookForm WebhooksSection
    shell/       AppShell AuthGate Brand MobileNavSheet MobileTopBar NotificationSettings ProjectHeader
                 ProjectLayout ProjectTabs ShortcutHelp Sidebar TabBarSlot ThemeToggle
    task/        ActivityCard DeletedTaskBanner FilesTable FooterActions HandoffCard HandoffDodSection LinkList
                 NoteHistory NotesEditor NotesSection OrphanedTaskBanner PropertyCard SubtaskList SubtaskRow
                 TaskDetail TaskEditForm TaskFlags TaskGithubControls TaskHeading TaskQuestions TaskSection
    tasks/       ArchiveDoneDialog DeleteTaskButton DodChip FilteredSummary NeedsInputBadge NewTaskForm
                 OrphanedPill SearchBox TaskCard TaskChips TaskFilterBar TaskListRow TrashList TrashView
    timeline/    LaneLabel SessionPanel TimelineChart TimelineLegend
  hooks/         useConfirm useDebouncedValue useDisclosure useEditDialog useHotkeys useListSelection
                 useLiveUpdates useMarkdownRaw useNotifications useProjectTasks useScrollIntoViewWhen
                 useScrollToHash useSearchParamState useTheme useTick
  lib/           (regrouped 2026-10-12, D-15)
    utils.ts     cn()
    activity/    activity activityFeed changelog digest timeline
    agents/      agentRoles agents auth users
    browser/     clipboard download editorKeys overlay theme
    common/      errors pager tones
    format/      index.ts time.ts duration.ts text.ts
    inbox/       inbox notify sound
    links/       editor github links prs repo
    nav/         hrefs nav search views
    notes/       markdown noteEntries noteHistory notes
    projects/    decisions forecast metrics overview projects schedules settings webhooks
    tasks/       board effort estimate graphLayout labels priority projectTasks reorder status taskEdit
                 taskFilters taskPages timeTravel trash                                  (+ tests next to each)
  pages/
    AgentsPage/ InboxPage/ OverviewPage/ ProjectsPage/ TaskPage/
    project/ BoardPage/ ListPage/ MetricsPage/ MilestonesPage/ NotesPage/ SettingsPage/ TimelinePage/
  test/
    renderStatic.tsx
```

---

## 5. File mapping (every current file)

Legend: `→` move (+ rename if the name changes), `split →` content distributed, `merge →` content moved into an
existing / new file, `delete` (verified: no importers on d842265). "WP" is the package that performs the move
(WCR-3 does all pure moves; the refactor of the content happens in the domain WP that owns the target folder,
section 13). Paths under `src/`.

### 5.1 `components/` root

| Current | Target | Notes |
|---|---|---|
| `components/ActivityTimeline.tsx` | `components/activity/ActivityTimeline/ActivityTimeline.tsx` | `describeActivity`, `describeLinks`, `protocolChip`, `actorLabel`, `str`, `statusText`, `truncate`, `isMove` → `lib/activity.ts` (WCR-2) |
| `components/ActivityTimeline.test.ts` | `lib/activity.test.ts` | tests the moved helpers (WCR-2) |
| `components/AgentChip.tsx` | **delete** | no importers |
| `components/ArchiveDoneDialog.tsx` | `components/tasks/ArchiveDoneDialog/` | |
| `components/BoardFilters.tsx` | `components/board/BoardFilters/` | `BOARD_MORE_FILTERS_ID` stays exported |
| `components/Breadcrumb.tsx` | `components/common/Breadcrumb/` | `shortId` → `lib/format/text.ts` (WCR-2) |
| `components/ConfirmDialog.tsx` | `components/common/ConfirmDialog/` | reimplemented on AlertDialog (WCR-5) |
| `components/DefinitionOfDoneCard.tsx` | merge → `components/settings/DodSection/DodSection.tsx` | `problemOf` → `settings/DodSection/dodProblem.ts` (+ new test) |
| `components/DeliveryLog.tsx` | `components/settings/DeliveryLog/` | `Envelope` → private `DeliveryLog/DeliveryEnvelope.tsx`; `DeliveryStatusChip` → `Badge` (WCR-8) |
| `components/DependencyChips.tsx` | **delete** | no importers |
| `components/DodChip.tsx` | `components/tasks/DodChip/` | |
| `components/EmptyState.tsx` | split → `components/common/EmptyState/`, `components/common/Loading/` | |
| `components/ExportModal.tsx` | `components/settings/ExportModal/` | `ExportBody` private file; `download()` → `ExportModal/download.ts` |
| `components/GithubImportModal.tsx` | `components/github/GithubImportModal/` | `RepoForm` → `github/RepoForm/` (shared with GithubSection); `IssuePicker`, `IssueRow`, `ResultLine`→`ImportResult`, `ImportBody` private files |
| `components/HandoffCard.tsx` | `components/task/HandoffCard/` | |
| `components/InlineText.tsx` | `components/common/InlineText/` | |
| `components/KanbanBoard.tsx` | `components/board/KanbanBoard/` | `containerOf`, `collisionDetection` → `KanbanBoard/dnd.ts` |
| `components/KanbanColumn.tsx` | split → `components/board/KanbanColumn/`, `components/board/KanbanItem/` | `COLUMN_PREFIX`, `columnId` exported from KanbanColumn |
| `components/LinkList.tsx` | `components/task/LinkList/` | `Chip` → private `LinkList/LinkChip.tsx`; `AddLinksForm` private; `linkRows`, `linkCountText` → `lib/links.ts` (WCR-2) |
| `components/LiveDot.tsx` | `components/common/LiveDot/` | |
| `components/Markdown.tsx`, `Markdown.test.tsx` | `components/common/Markdown/` | |
| `components/MarkdownText.tsx` | split → `components/common/MarkdownText/`, `components/common/MarkdownToggle/` | |
| `components/MessagesPanel.tsx` | split → `components/notes/MessagesPanel/`, `components/notes/MessageItem/` | |
| `components/MessagesPanel.test.tsx` | `components/notes/MessageItem/MessageItem.test.tsx` | tests `MessageItem` only |
| `components/Modal.tsx` | `components/ui/Modal/` | shim on Dialog in WCR-5, **delete** in WCR-11 |
| `components/NewTaskForm.tsx` | `components/tasks/NewTaskForm/` | |
| `components/NoteHistory.tsx` | `components/task/NoteHistory/` | `VersionItem` private `NoteHistory/NoteVersionItem.tsx` |
| `components/NotesEditor.tsx` | `components/task/NotesEditor/` | |
| `components/NotificationSettings.tsx` | `components/shell/NotificationSettings/` | `BellIcon` → `ui/Icon` (`name="bell"`); `Check` private |
| `components/OrphanedPill.tsx` | `components/tasks/OrphanedPill/` | |
| `components/ProgressBar.tsx` | `components/ui/ProgressBar/` | |
| `components/ProjectNotesPanel.tsx` | `components/notes/ProjectNotesPanel/` | 409 alert → `notes/NotesConflictAlert/` (WCR-10) |
| `components/QuestionHistory.tsx` | `components/questions/QuestionHistory/` | |
| `components/QuestionPrompt.tsx` | `components/questions/QuestionCard/QuestionCard.tsx` | only `variant="card"` is used (TaskPage): the default variant and the `task` prop are **deleted**; `errorText` → `lib/errors.ts` |
| `components/QuestionsBanner.tsx`, `.test.tsx` | `components/questions/QuestionsBanner/` | `inboxQuestionHref` → `lib/hrefs.ts` (WCR-2) |
| `components/ShortcutHelp.tsx` | `components/shell/ShortcutHelp/` | |
| `components/SortableList.tsx` | split → `components/common/SortableList/`, `components/common/DragHandle/` | `HandleContext`, `DragHandleProvider`, `HandleProps` live in `DragHandle/` |
| `components/StatusBadge.tsx` | `components/common/StatusBadge/` | |
| `components/SubtaskRow.tsx` | `components/task/SubtaskRow/` | `SubtaskDetails` private file; `NEXT`, `MARK`, `MARK_CLASSES` → `lib/status.ts` (WCR-2) |
| `components/TaskCard.tsx` | `components/tasks/TaskCard/` | `taskHref` → `lib/hrefs.ts` (WCR-2); `DeleteTaskButton` → `tasks/DeleteTaskButton/`; `CardFooter` private `TaskCard/TaskCardFooter.tsx` |
| `components/TaskChips.tsx`, `.test.tsx` | `components/tasks/TaskChips/` | `NeedsInputBadge` → `tasks/NeedsInputBadge/`; `MilestoneNamesContext` → `TaskChips/MilestoneNamesContext.ts`; `waitingOn` → `TaskChips/waitingOn.ts` |
| `components/TaskFilterBar.tsx` | `components/tasks/TaskFilterBar/` | `SearchBox` → `tasks/SearchBox/`; `TASK_SEARCH_ID`, `FilterCounts`, `FilterChange` → `lib/taskFilters.ts` (WCR-2; fixes hooks→components import) |
| `components/TaskRow.tsx`, `.test.tsx` | `components/tasks/TaskListRow/` | **rename** `TaskRow` → `TaskListRow` (two `TaskRow`s today) |
| `components/ThemeToggle.tsx` | `components/shell/ThemeToggle/` | |
| `components/TokenGate.tsx` | `components/shell/AuthGate/AuthGate.tsx` | `TokenGate` → private `AuthGate/TokenForm.tsx`; `login` → `AuthGate/login.ts` |
| `components/TrashList.tsx` | `components/tasks/TrashList/` | inner `TaskRow` / `SubtaskRow` → private `TrashTaskRow.tsx` / `TrashSubtaskRow.tsx` (rename) |
| `components/WebhookForm.tsx` | `components/settings/WebhookForm/` | `errorLines` → `lib/errors.ts` (WCR-2) |

### 5.2 `components/<domain>/`

| Current | Target | Notes |
|---|---|---|
| `agents/AgentRow.tsx` | `agents/AgentRow/` | `agentRowHref` stays (uses `lib/hrefs`) |
| `agents/AgentsTable.tsx` | `agents/AgentsTable/` | `sortAgentRows` → `lib/agents.ts` (WCR-10) |
| `agents/OrphanedBanner.tsx` | `agents/OrphanedBanner/` | |
| `agents/StateFilter.tsx` | `agents/StateFilter/` | |
| `inbox/OptionButtons.tsx`, `.test.tsx` | `inbox/OptionButtons/` | |
| `inbox/QuestionDetail.tsx` | `inbox/QuestionDetail/` | |
| `inbox/QuestionList.tsx` | `inbox/QuestionList/` | `InboxTab` type stays exported |
| `inbox/QuestionListRow.tsx` | `inbox/QuestionListRow/` | |
| `inbox/ShortcutsFooter.tsx` | **delete** (WCR-7) | replaced by `common/ShortcutsFooter` `variant="text"` + `INBOX_SHORTCUTS` |
| `inbox/TaskSummaryCards.tsx` | `inbox/TaskSummaryCards/` | `GLYPHS` → `lib/status.ts` `STATUS_STYLE[s].glyph` |
| `metrics/AgentsCard.tsx` | `metrics/AgentsCard/` | |
| `metrics/TaskStatusRow.tsx` | `metrics/TaskStatusRow/` | inner `SubtaskRow` → private `SubtaskStatusRow.tsx` (rename); `barTitle` → `lib/metrics.ts` |
| `metrics/TimeInStatusCard.tsx` | `metrics/TimeInStatusCard/` | `Legend` private `StatusLegend.tsx` |
| `metrics/metrics.test.tsx` | split → `metrics/AgentsCard/AgentsCard.test.tsx`, `metrics/TaskStatusRow/TaskStatusRow.test.tsx` | |
| `milestones/MilestoneForm.tsx` | `milestones/MilestoneForm/` | `milestoneProgressText` → `MilestoneForm/milestoneProgressText.ts` |
| `milestones/MilestonesPanel.tsx` | `milestones/MilestonesPanel/` | `milestoneTasksHref` → `lib/hrefs.ts` (WCR-2) |
| `overview/AgentsAside.tsx` | `overview/AgentsAside/` | |
| `overview/StatTiles.tsx` | `overview/StatTiles/` | |
| `overview/TaskRow.tsx` | `overview/OverviewTaskRow/` | **rename**; `AgentMeta` private |
| `overview/TaskRowList.tsx` | `overview/OverviewTaskList/` | **rename**; `GROUP_ANCHORS` stays exported |
| `overview/TaskRow.test.tsx` | split → `OverviewTaskRow/`, `OverviewTaskList/`, `StatTiles/`, `AgentsAside/` tests | |
| `projects/NewProjectCard.tsx` | `projects/NewProjectCard/` | |
| `projects/ProjectCard.tsx` | `projects/ProjectCard/` | |
| `projects/ShortcutsFooter.tsx` | `common/ShortcutsFooter/` | `FooterShortcut` type + `PROJECTS_SHORTCUTS` → `lib/shortcuts.ts` |
| `projects/ProjectCard.test.tsx` | split → `ProjectCard/`, `NewProjectCard/`, `common/ShortcutsFooter/` tests | |
| `settings/DodSection.tsx` | `settings/DodSection/` | the pass-through is replaced by the DefinitionOfDoneCard body |
| `settings/ExportSection.tsx` | `settings/ExportSection/` | `archivedTasksHref`, `trashHref` → `lib/hrefs.ts` (WCR-2) |
| `settings/GeneralSection.tsx`, `.test.tsx` | `settings/GeneralSection/` | private `Field` → `common/FormField` (WCR-8) |
| `settings/GithubSection.tsx` | `settings/GithubSection/` | private `RepoForm` → `github/RepoForm` (WCR-8) |
| `settings/SettingsNav.tsx` | `settings/SettingsNav/` | `SETTINGS_SECTIONS`, `activeSettingsSection` → `SettingsNav/sections.ts` |
| `settings/SettingsSection.tsx` | `common/SectionCard/` | generalised (WCR-5); `SettingsSection` name deleted in WCR-8 |
| `settings/TemplateForm.tsx` | `settings/TemplateForm/` | |
| `settings/TemplatesSection.tsx` | `settings/TemplatesSection/` | |
| `settings/WebhookCard.tsx` | `settings/WebhookCard/` | `RecentDeliveries` private file |
| `settings/WebhooksSection.tsx` | `settings/WebhooksSection/` | |
| `shell/AppShell.tsx` | `shell/AppShell/` | mobile sheet → `shell/MobileNavSheet/` (WCR-10) |
| `shell/MobileTopBar.tsx` | `shell/MobileTopBar/` | `MenuIcon` → `ui/Icon` |
| `shell/ProjectHeader.tsx` | `shell/ProjectHeader/` | `AgentPresence` private file; `staleLast` → `lib/agents.ts` |
| `shell/ProjectLayout.tsx` | `shell/ProjectLayout/` | `useProjectLayout`, `ProjectOutletContext` → `ProjectLayout/useProjectLayout.ts` (re-exported) |
| `shell/ProjectTabs.tsx` | `shell/ProjectTabs/` | |
| `shell/Sidebar.tsx` | `shell/Sidebar/` | `Brand` → `shell/Brand/`; `navItemClass` → `ui/NavItem` `navItemVariants` |
| `shell/TabBarSlot.tsx` | `shell/TabBarSlot/` | |
| `shell/sidebar.test.tsx` | split → `shell/Sidebar/Sidebar.test.tsx`, `shell/ProjectTabs/ProjectTabs.test.tsx` | |
| `task/ActivityCard.tsx` | `task/ActivityCard/` | body replaced by `ActivityTimeline` (WCR-6) |
| `task/FilesTable.tsx` | `task/FilesTable/` | |
| `task/FooterActions.tsx` | `task/FooterActions/` | |
| `task/HandoffDodSection.tsx` | `task/HandoffDodSection/` | `DodChecklist` private file |
| `task/NotesSection.tsx` | `task/NotesSection/` | `AppendNoteRow` private file |
| `task/PropertyCard.tsx` | `task/PropertyCard/` | `Row` → private `PropertyRow.tsx`, `TaskLink` private; `STATUS_TEXT`, `STATUS_DOT` → `lib/status.ts` |
| `task/PropertyCard.test.tsx` | split → `task/PropertyCard/PropertyCard.test.tsx`, `task/FooterActions/FooterActions.test.tsx` | |
| `task/SubtaskList.tsx` | `task/SubtaskList/` | `AddSubtaskRow` private file |
| `task/TaskEditForm.tsx` | `task/TaskEditForm/` | |
| `timeline/LaneLabel.tsx` | `timeline/LaneLabel/` | |
| `timeline/SessionPanel.tsx` | `timeline/SessionPanel/` | |
| `timeline/TimelineChart.tsx` | `timeline/TimelineChart/` | `Lane`, `Marker` private `TimelineLane.tsx`, `TimelineMarker.tsx`; `laneKey`, `ActiveSession` → `lib/timeline.ts` |
| `timeline/timeline.test.tsx` | split → `LaneLabel/`, `SessionPanel/` tests | |
| `ui/Chip.tsx` | `ui/Chip/` | shim on Badge (WCR-5), **delete** WCR-11 |
| `ui/Dot.tsx` | `ui/Dot/` | `DotTone`, `DOT_TONES` → `lib/tones.ts` (WCR-2) |
| `ui/Eyebrow.tsx` | `ui/Eyebrow/` | |
| `ui/Keycap.tsx` | `ui/Keycap/` | gains `size: 'sm' \| 'md'` (md = ShortcutHelp `kbd`) |
| `ui/OutlinePill.tsx` | `ui/OutlinePill/` | shim on Toggle (WCR-5), **delete** WCR-11 |
| `ui/SegmentedControl.tsx` | `ui/SegmentedControl/` | reimplemented on Tabs, props unchanged; `segmentedNextIndex` deleted (Radix owns roving focus) |
| `ui/StatTile.tsx` | `ui/StatTile/` | |
| `ui/StatusStackBar.tsx` | `ui/StatusStackBar/` | `STACK_PALETTES` → `lib/status.ts` `STATUS_STYLE[s].bar` (WCR-2) |
| `ui/index.ts` | **delete** (WCR-3) | barrel; the only importer (WebhookCard) uses folder paths |
| `ui/ui.test.tsx` | split → `ui/SegmentedControl/`, `ui/Badge/` (Chip cases), `common/StatusBadge/`, `ui/StatusStackBar/`, `ui/Toggle/` (OutlinePill cases), `ui/Dot/`, `common/LiveDot/`, `tasks/DodChip/`, `ui/Keycap/`, `ui/StatTile/` tests | WCR-3 splits as-is; WCR-5 rewrites assertions that depended on `lib/ui` helpers |

### 5.3 `pages/`

| Current | Target | Notes |
|---|---|---|
| `pages/AgentsPage.tsx`, `.test.tsx` | `pages/AgentsPage/` | local `currentTasks` **deleted** → `currentTaskByAgent` (`lib/overview.ts`, identical logic) |
| `pages/InboxPage.tsx`, `.test.tsx` | `pages/InboxPage/` | |
| `pages/OverviewPage.tsx` | `pages/OverviewPage/` | |
| `pages/ProjectsPage.tsx` | `pages/ProjectsPage/` | `NewProjectForm` → `components/projects/NewProjectForm/` |
| `pages/TaskPage.tsx` | `pages/TaskPage/TaskPage.tsx` (route param, loading, error) | `TaskBody` → `components/task/TaskDetail/`; `TaskHeading` → `task/TaskHeading/`; `TaskFlags` → `task/TaskFlags/`; `GithubControls` → `task/TaskGithubControls/`; `QuestionsSection` → `task/TaskQuestions/`; the trash banner → `task/DeletedTaskBanner/`; the orphaned banner → `task/OrphanedTaskBanner/` |
| `pages/TaskPage.test.tsx` | split → `pages/TaskPage/TaskPage.test.tsx` (page cases), `task/TaskEditForm/TaskEditForm.test.tsx`, `lib/taskEdit.test.ts` (helper cases) | |
| `pages/TimelinePage.tsx` | `pages/project/TimelinePage/` | it is a project tab; `Legend` → `timeline/TimelineLegend/` |
| `pages/project/BoardPage.tsx` | `pages/project/BoardPage/` | |
| `pages/project/ListPage.tsx` | `pages/project/ListPage/` | `Shortcut` → `common/ShortcutsFooter`; Activity aside → `activity/ProjectActivityPanel/` |
| `pages/project/MetricsPage.tsx` | `pages/project/MetricsPage/` | four tiles → `metrics/MetricsTiles/` |
| `pages/project/MilestonesPage.tsx`, `.test.tsx` | `pages/project/MilestonesPage/` | MilestoneForm cases of the test → `milestones/MilestoneForm/MilestoneForm.test.tsx` |
| `pages/project/NotesPage.tsx` | `pages/project/NotesPage/` | |
| `pages/project/SettingsPage.tsx`, `.test.tsx` | `pages/project/SettingsPage/` | |

### 5.4 `api/`

| Current | Target |
|---|---|
| `api/client.ts`, `api/keys.ts`, `api/invalidate.ts` (+ 2 tests) | unchanged (imports → `@/`) |
| `api/queries.ts` lines 65–77, 329–342, 660–673, 753–772 | `api/queries/projects.ts`: `useProjects`, `useProject`, `useProjectNotes`, `useCreateProject`, `useUpdateProject`, `useSetProjectNotes`, `ProjectWithCounts` re-export |
| 91–121, 344–470 (task parts) | `api/queries/tasks.ts`: `useTasks`, `useTask`, `useTrash`, `useCreateTask`, `useUpdateTask` (+`UpdateTaskVars`), `useMoveTask` (+`MoveTaskVars`), `useArchiveDone`, `useDeleteTask` (+vars), `useRestoreTask` (+vars) |
| 471–590 | `api/queries/subtasks.ts`: `useRestoreSubtask`, `useAddSubtasks`, `useUpdateSubtask`, `useMoveSubtask`, `useDeleteSubtask` (+ their `*Vars`) |
| 123–138, 592–623 | `api/queries/notes.ts`: `useNoteVersions`, `useAddNote` (+`AddNoteVars`) |
| 625–658 | `api/queries/links.ts`: `useAddLinks` (+`AddLinksVars`) |
| 140–147 | `api/queries/activity.ts`: `useProjectActivity` |
| 149–162 | `api/queries/agents.ts`: `useAgents`, `useProjectAgents` |
| 164–174 | `api/queries/overview.ts`: `useOverview` |
| 176–189 | `api/queries/metrics.ts`: `useProjectMetrics` |
| 191–198 | `api/queries/timeline.ts`: `useTimeline` |
| 200–209 | `api/queries/changelog.ts`: `useChangelogMarkdown` |
| 211–223, 803–814 | `api/queries/messages.ts`: `useProjectMessages`, `usePostMessage` |
| 225–291, 774–801 | `api/queries/questions.ts`: `projectQuestionsOptions`, `useProjectQuestions`, `QuestionWithProject`, `QuestionsAcross`, `useQuestionsAcross`, `useAnswerQuestion`, `useCancelQuestion` (+ private `NO_QUESTIONS`) |
| 293–299, 712–751 | `api/queries/milestones.ts`: `useMilestones`, `useCreateMilestone`, `useUpdateMilestone`, `useDeleteMilestone` |
| 301–307, 675–710 | `api/queries/templates.ts`: `useTemplates`, `useCreateTemplate`, `useUpdateTemplate`, `useDeleteTemplate` |
| 816–898 | `api/queries/webhooks.ts`: `useWebhooks`, `useWebhookDeliveries`, `useWebhookDelivery`, `useCreateWebhook`, `useUpdateWebhook`, `useDeleteWebhook`, `useTestWebhook`, `useRetryDelivery` |
| 900–969 | `api/queries/github.ts`: `useGithubStatus`, `useGithubIssues`, `useImportGithubIssues`, `useExportTaskToGithub`, `useUnlinkExternalRef` |
| 309–323 + private `invalidate*` helpers at 675, 712, 774, 849 | `api/queries/invalidation.ts` (internal; not in `index.ts`) |
| — | `api/queries/index.ts`: `export * from './projects';` … for every public module |

Line numbers are those of d842265; WCR-4 verifies by symbol, not by line. The public surface of `@/api/queries` is
unchanged, so no consumer edits are needed.

### 5.5 `lib/` (affected files)

| Current | Change |
|---|---|
| `lib/format.ts` | split → `lib/format/time.ts` (`timeAgo`), `lib/format/text.ts` (`splitLines`); `isLive`, `agentState`, `agentStateTitle`, `AgentState` → `lib/agents.ts`; `statusLabel`, `STATUS_TONES`, `statusClasses`, `BOARD_STATUSES` → `lib/status.ts` (`BOARD_STATUSES` becomes `STATUS_ORDER`); `overviewGroupLabel` → `lib/overview.ts`. File deleted. |
| `lib/board.ts` | `COLUMN_TONES` → `STATUS_STYLE[s].dot`; imports `DotTone` from `lib/tones.ts` (no `components/` import any more) |
| `lib/metrics.ts` | `formatDuration` → `lib/format/duration.ts`; `METRICS_STATUS_ORDER` → `STATUS_ORDER`; `METRICS_BAR_CLASSES` **deleted** (dead duplicate of the metrics palette); gains `barTitle` (from TaskStatusRow) |
| `lib/timeline.ts` | `formatClock`, `formatDay`, `formatWindowTime` → `lib/format/time.ts`; gains `laneKey`, `ActiveSession` |
| `lib/notes.ts` | unchanged API (domain text builders); imports formatters from `@/lib/format` |
| `lib/inbox.ts` | `compactAgo` → `lib/format/time.ts` |
| `lib/overview.ts` | `shortAgo` → `lib/format/time.ts`; gains `overviewGroupLabel` |
| `lib/agents.ts` | gains `isLive`, `agentState`, `agentStateTitle`, `AgentState` (WCR-2), `sortAgentRows`, `staleLast` (WCR-10) |
| `lib/activityTone.ts`, `.test.ts` | merge → `lib/activity.ts`, `lib/activity.test.ts` |
| `lib/links.ts` | gains `linkRows`, `linkCountText`, `removeLinkPatch` |
| `lib/taskFilters.ts` | gains `TASK_SEARCH_ID`, `FilterCounts`, `FilterChange` |
| `lib/webhooks.ts` | `ChipTone` → `BadgeTone` from `lib/tones.ts`; `DELIVERY_STATUS_CLASSES` deleted in WCR-8 (callers use `<Badge tone={DELIVERY_STATUS_TONES[s]}>`); test updated |
| `lib/ui.ts` | `ChipTone`, `CHIP_TONES`, `chipTone` → `lib/tones.ts` (WCR-2); the remaining class strings are reproduced by cva variants in WCR-5 and the file is **deleted** in WCR-11 |
| `lib/clipboard.ts` | uses `topOverlay()` from `lib/overlay.ts` (section 11) |
| `lib/shortcuts.ts` | gains `FooterShortcut`, `PROJECTS_SHORTCUTS`, `LIST_SHORTCUTS`, `INBOX_SHORTCUTS` |
| `lib/settings.ts` | `fieldErrorsOf` reuses `zodIssues()` from `lib/errors.ts` |
| new | `lib/utils.ts`, `lib/tones.ts`, `lib/status.ts`, `lib/format/{index,time,duration,text}.ts`, `lib/hrefs.ts`, `lib/errors.ts`, `lib/editorKeys.ts`, `lib/overlay.ts`, `lib/activity.ts` (+ tests) |
| `hooks/useInboxCount.ts` | **delete** (no importers) |

---

## 6. Consolidated lib modules (WCR-2)

### 6.1 `lib/tones.ts`

```ts
export type BadgeTone = 'neutral' | 'accent' | 'purple' | 'purple-solid' | 'amber' | 'green' | 'red';
export const BADGE_TONE_CLASSES: Record<BadgeTone, string>;   // = today's CHIP_TONES (lib/ui.ts)
export type DotTone = 'live' | 'idle' | 'idle-attention' | 'stale' | 'waiting' | 'accent' | 'purple' | 'green'
  | 'amber' | 'red' | 'neutral' | 'todo' | 'connecting' | 'offline';
export const DOT_TONE_CLASSES: Record<DotTone, string>;       // = today's DOT_TONES (ui/Dot.tsx)
```

### 6.2 `lib/status.ts` (the single status colour source)

```ts
export const STATUS_ORDER = ['todo', 'in_progress', 'blocked', 'done'] as const satisfies readonly Status[];
export interface StatusStyle {
  label: string;                          // 'To do' …
  badge: BadgeTone;                       // was STATUS_TONES (lib/format)
  dot: DotTone;                           // was COLUMN_TONES (lib/board) = STATUS_DOT (PropertyCard)
  text: string;                           // was STATUS_TEXT (PropertyCard status select)
  bar: { projects: string; metrics: string };     // was STACK_PALETTES (ui/StatusStackBar)
  mark: { glyph: string; className: string };      // was MARK + MARK_CLASSES (SubtaskRow default variant)
  glyph: { glyph: string; className: string };     // was GLYPHS (inbox/TaskSummaryCards)
}
export const STATUS_STYLE: Record<Status, StatusStyle>;
export function statusLabel(status: Status): string;
export const NEXT_STATUS: Record<Status, Status>;   // was NEXT (SubtaskRow)
```

Values are copied verbatim from the maps they replace (they already agree where they overlap; `activityTone`'s
status mapping uses `STATUS_STYLE[s].dot`, whose `todo` = `bg-col-todo` = today's `neutral`). Test:
`lib/status.test.ts` snapshots the class strings so drift is visible.

### 6.3 `lib/format/`

| File | Exports |
|---|---|
| `time.ts` | `timeAgo(iso, now)` (from format.ts), `shortAgo` (overview.ts), `compactAgo` (inbox.ts), `absoluteTime(iso)` (`new Date(iso).toLocaleString()`), `localClockTime(iso)` (`toLocaleTimeString`, DeliveryLog), `formatClock`, `formatDay`, `formatWindowTime` (timeline.ts) |
| `duration.ts` | `formatDuration` (metrics.ts) |
| `text.ts` | `splitLines` (format.ts), `truncate(s, n = 120)` (ActivityTimeline), `shortId` (Breadcrumb), `countLabel(n, singular, plural = singular + 's')` → `"3 tasks"`, `plural(n, singular, plural?)` → `"tasks"` |
| `index.ts` | re-exports the three modules |

`shortAgo` and `compactAgo` differ for 10–59 s (`now` vs `42s`) and both are kept with doc comments. The ~25
hand-written `n === 1 ? '' : 's'` joins are migrated to `countLabel` / `plural` by the WP that owns each file. Tests
for moved functions move from `metrics.test.ts`, `timeline.test.ts`, `inbox.test.ts`, `overview.test.ts` into
`lib/format/*.test.ts`; `timeAgo` (untested today) gets tests.

### 6.4 `lib/hrefs.ts`

```ts
export const projectHref = (projectId: string) => `/projects/${encodeURIComponent(projectId)}`;
export function taskPath(projectId: string, taskId: string, opts?: { focusQuestion?: boolean }): string;
export function taskHref(task: { id: string; projectId: string; openQuestions: number }): string; // focus when > 0
export const inboxQuestionHref = (questionId: string) => `/inbox?question=${encodeURIComponent(questionId)}`;
export const milestoneTasksHref = (projectId: string, milestoneId: string) => string;   // from MilestonesPanel
export const archivedTasksHref = (projectId: string) => string;                         // from ExportSection
export const trashHref = (projectId: string) => string;                                 // from ExportSection
```

Replaces 12 hand-built task paths (TaskCard, TimelineChart, SessionPanel, TrashList, PropertyCard, ActivityTimeline,
OrphanedBanner, AgentRow, TaskStatusRow, GithubImportModal, InboxPage, QuestionDetail) and 3 inbox links
(QuestionsBanner, overview TaskRow, AgentRow). Ids are nanoids, so `encodeURIComponent` is a no-op and test hrefs stay
the same. `lib/nav.ts` keeps the tab hrefs.

### 6.5 `lib/errors.ts`

```ts
export function isApiError(err: unknown, status?: number): err is ApiError;
export const isConflict = (err: unknown): err is ApiError => isApiError(err, 409);
export const isUnavailable = (err: unknown): err is ApiError => isApiError(err, 503);
export function errorMessage(err: unknown, opts?: { conflict?: string; unavailable?: string }): string;
export function zodIssues(err: unknown): Array<{ path: string; message: string }>;  // ApiError 400 details
export function errorLines(err: unknown): string[];   // from WebhookForm (zod lines, else [message])
export const QUESTION_CONFLICT_TEXT = 'Already answered or closed; refreshing.';
```

### 6.6 `lib/editorKeys.ts`

```ts
export interface EditorKeyOptions {
  onSave?: () => void;
  onCancel?: () => void;
  /** 'mod+enter' (default): Ctrl/Cmd+Enter saves; 'enter': Enter without Shift saves (IME composition ignored). */
  save?: 'enter' | 'mod+enter';
  /** preventDefault on handled keys (default true). */
  preventDefault?: boolean;
}
type KeyLike = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'preventDefault'> & { nativeEvent?: { isComposing?: boolean } };
export function editorKeyDown(opts: EditorKeyOptions): (e: KeyLike) => void;
```

Pure, tested with fake events. Replaces the Escape / Ctrl+Enter handling in InlineText (2), NotesEditor,
DodSection (ex DefinitionOfDoneCard), ProjectNotesPanel, TaskEditForm, MessagesPanel (`save: 'enter'`). `SearchBox`
keeps its two-stage Escape (clear, then blur).

### 6.7 `lib/activity.ts`

`describeActivity`, `describeLinks` (private), `protocolChip`, `actorLabel` (from ActivityTimeline.tsx),
`activityTone` + `ActivityTone` (from activityTone.ts; `ActivityTone` is a subset of `DotTone`).

### 6.8 `lib/overlay.ts`

See section 11.

---

## 7. `api/queries` split (WCR-4)

Mechanical (table 5.4). Rules: each module imports `apiFetch`, `keys`, `invalidateForEvent` and the private helpers
from `./invalidation`; no behaviour change; `index.ts` re-exports with `export * from`. `api/queries.ts` is deleted.
Acceptance: `git diff --stat` shows only `src/api/queries*`; `rg "from '@/api/queries/" src` returns nothing outside
`src/api` (consumers keep `@/api/queries`).

---

## 8. Shared primitives, components and hooks (WCR-5)

Class strings below are today's (`lib/ui.ts` and the components named); copy them exactly.

### 8.1 `ui/` (shadcn and design primitives)

| Component | API | Styling / notes |
|---|---|---|
| `Button` | `Button(props: ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { asChild?: boolean })`; `buttonVariants({ variant, size })` | variants: `secondary` (= `btn`, default), `primary` (`btnPrimary`), `danger` (`btnDanger`), `purple` (`btnPurple`), `ghostPurple` (`btnGhostPurple`), `link` (`btnLink`, no base), `icon` (`btnIcon`, no base), `subtle` (NoteHistory `smallBtn`: `rounded border border-line-input px-1.5 py-0.5 text-xs text-fg-body hover:bg-bg`). sizes: `default`, `sm` (`min-h-0 px-3 py-1.5`), `xs` (`min-h-0 px-2 py-0.5 text-xs`), `lg` (`min-h-10 px-4 py-[9px]`; `primary`+`lg` = `btnPrimaryLg`). `type="button"` unless given. `asChild` (Radix `Slot`) for `<Link>` buttons. |
| `Input`, `Textarea` | native props + `VariantProps<typeof inputVariants>` | base = `input`; `mono` (`font-mono text-xs` = `inputMono`); `size`: `default`, `sm` (`py-[7px] text-[13px]`), `xs` (`py-1 text-xs`); `inline` (`w-auto`, replaces the `input.replace('block w-full', 'block')` hacks). |
| `Label` | Radix Label + `variant`: `default` (`mb-1 block text-xs font-medium text-muted` = `label`), `strong` (`text-xs font-semibold text-fg-body`, the `fieldLabel` of GeneralSection / MessagesPanel / QuestionDetail), `inline` (`flex items-center gap-1.5 text-[13px] text-muted`) | |
| `Card` | `Card({ as = 'div', radius = 'card', className, ...rest })`, `cardVariants` | `card` / `cardBoard`; `divided` stays a utility (`divide-y divide-divider`) |
| `Badge` | `Badge({ tone, semantic, mono, tip, className, children })`, `badgeVariants` | = `Chip` (pill `rounded-full px-2 py-px text-xs`, `BADGE_TONE_CLASSES`, `semantic` → `font-semibold`, `mono` → `font-mono text-[11px]`); `tip` wraps in `Tip` |
| `Dialog` | Radix re-exports + `DialogContent({ title, description?, size = 'default' \| 'wide', hideClose?, children, ...ContentProps })` | Portal + Overlay `fixed inset-0 z-50 bg-black/50`; content `fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2 w-[min(32rem,calc(100vw-2rem))]` (`wide`: `48rem`) `max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-card border border-line bg-surface p-5 text-fg shadow-xl focus:outline-none`; header `mb-4 flex items-center justify-between`, `DialogTitle` `text-base font-semibold`, close button text `x`, `aria-label="Close"`, `rounded-ctl p-1 text-muted hover:bg-chip`. No `description` → pass `aria-describedby={undefined}` (silences the Radix warning). |
| `AlertDialog` | Radix re-exports + `AlertDialogContent({ title, children })` | same box and header as Dialog (default size). Today's ConfirmDialog shows the Modal header with the `x`; keep it 1:1 by rendering that `x` as an `AlertDialogCancel asChild` button (AlertDialog has no `Close` part) |
| `Sheet` | `Sheet`, `SheetContent({ side: 'left', title, className, children })` | Dialog-based; overlay `fixed inset-0 z-40 bg-black/40`; content `fixed inset-y-0 left-0 z-40 w-[min(280px,85vw)] overflow-y-auto border-r border-line bg-surface shadow-xl`; `title` rendered visually hidden |
| `Select` | `Select<V extends string>({ id?, 'aria-label'?, value: V, onValueChange(v: V), options: ReadonlyArray<SelectOption<V>>, placeholder?, variant?: 'input' \| 'button' \| 'link', size?: 'default' \| 'sm' \| 'xs', disabled?, className?, contentClassName? })`; `SelectOption<V> = { value: V; label: ReactNode; textValue?: string; disabled?: boolean }`; low-level parts (`SelectRoot`, `SelectTrigger`, `SelectContent`, `SelectItem`, `SelectGroup`, `SelectLabel`, `SelectSeparator`) exported for composites | **`''` values**: Radix forbids `value=""` on items; the wrapper maps `''` ↔ the sentinel `'__awm_empty__'` both ways (all "All / None / Everyone" options use `''` today). **SSR**: render `<SelectValue>{selectedOption?.label ?? placeholder}</SelectValue>` so the static markup shows the current label. Trigger: `input` variant = `input` classes + `flex items-center justify-between gap-2 text-left` + chevron (`Icon name="chevron-down" className="size-4 shrink-0 text-muted"`); `button` = BoardFilters `agentSelect`; `link` = `btnLink` (no chevron; "Add dependency"). Content: `position="popper" sideOffset={4}`, `z-50 max-h-[min(var(--radix-select-content-available-height),20rem)] min-w-[var(--radix-select-trigger-width)] overflow-y-auto rounded-ctl border border-line bg-surface p-1 text-sm text-fg shadow-md`; item `relative flex cursor-default select-none items-center rounded-seg py-1.5 pl-2 pr-8 outline-none data-[highlighted]:bg-bg data-[disabled]:opacity-50` + check icon on the right. |
| `Tabs` | Radix re-exports + `TabsList`, `TabsTrigger` with `variant: 'segmented' \| 'underline'`; `tabsListVariants`, `tabsTriggerVariants` | segmented = `segTrack` / `segTab` (active via `data-[state=active]:bg-surface data-[state=active]:font-semibold data-[state=active]:text-fg data-[state=active]:shadow-sm`, inactive `text-fg-body hover:text-fg`); underline = ProjectTabs `tabClass` |
| `SegmentedControl` | props unchanged (`options`, `value`, `onChange`, `aria-label`, `className`); option `title` → `Tip` | `Tabs` (`activationMode="automatic"`) + `TabsList` + `TabsTrigger`s, no panels |
| `Toggle` | Radix Toggle + `variant: 'pill' \| 'button' \| 'chip'`, `tone: 'neutral' \| 'purple'`; `toggleVariants` | pill = `pillOutline(active, tone)` with `data-[state=on]:` classes; button = secondary button + on `bg-surface-muted font-semibold` (ProjectNotesPanel "Raw Markdown"); chip = WebhookForm status chip |
| `ToggleGroup` | Radix ToggleGroup + `variant: 'segment' \| 'chip'` | segment = MarkdownToggle (`inline-flex shrink-0 overflow-hidden rounded border border-line`; item `px-1.5 py-0.5 text-xs text-muted hover:bg-chip data-[state=on]:bg-surface-muted data-[state=on]:font-medium data-[state=on]:text-fg`); single mode ignores the empty value Radix emits when the active item is clicked again |
| `Tooltip` | `TooltipProvider`, `Tooltip`, `TooltipTrigger`, `TooltipContent` + **`Tip({ content, children, side = 'top', wrap = false })`** | `Tip`: returns `children` unchanged when `content` is empty; trigger `asChild`; string content also sets `data-tip`; `wrap` puts the child in `<span tabIndex={0} className="inline-flex">` (needed for **disabled** triggers, which receive no pointer events). Content: `z-50 max-w-xs whitespace-pre-line rounded-ctl bg-primary-btn px-2 py-1 text-xs text-primary-btn-fg shadow-md`, `sideOffset={4}`. Provider at the app root: `delayDuration={500}`, `skipDelayDuration={200}`. |
| `Dot` | `Dot({ tone, label?, square?, className })` (`title` prop replaced) | `label` → `role="img" aria-label={label}` + `Tip`; without label `aria-hidden` (as today) |
| `Keycap` | + `size: 'sm' \| 'md'` | md = ShortcutHelp `kbd` (`min-w-6 bg-bg px-1.5 py-0.5 text-xs`) |
| `Eyebrow`, `StatTile`, `ProgressBar`, `StatusStackBar` | unchanged API; `StatusStackBar` reads colours from `STATUS_STYLE[s].bar[palette]`, `title` → `aria-label` + `Tip` | |
| `NavItem` | `navItemVariants({ active, tone: 'accent' \| 'neutral' })` (cva only) | accent = Sidebar `navItemClass`; neutral = SettingsNav item |
| `Icon` | `Icon({ name: 'chevron-down' \| 'check' \| 'bell' \| 'bell-off' \| 'menu' \| 'close', className })` | inline SVG paths (bell and menu copied from NotificationSettings / MobileTopBar) |
| `Popover` | Radix re-exports + `PopoverContent` (`align="start"`, `sideOffset={4}`, `popoverPanelClass`) | portalled `role="dialog"` panel (`data-state="open"` → `useHotkeys` quiet); closes on Esc / outside click |
| `MultiSelect` | `MultiSelect({ id?, 'aria-label'?, options: ReadonlyArray<{ value; label; textValue?; disabled? }>, value: readonly string[], onValueChange(v: string[]), placeholder?, noun?, summary?, emptyText?, rows = 6, size?, disabled? })` | Q-1 / D-10: trigger = `selectTriggerVariants({ variant: 'input' })` + chevron, text = `summary(picked)` › `countLabel(n, noun)` › the single label › `N selected`; placeholder (muted, `data-placeholder`) when empty; Popover with native checkboxes (D-9), `rows` visible then scroll; value keeps option order |
| shims `Modal`, `Chip`, `OutlinePill` | old props | implemented on `Dialog` / `Badge` / `Toggle`; deleted in WCR-11 |

### 8.2 `common/`

| Component | API | Replaces |
|---|---|---|
| `ConfirmDialog` | `{ open; onOpenChange(open: boolean); title: string; children: ReactNode; confirmLabel: string; pendingLabel?: string; danger?: boolean (default true); pending?: boolean; error?: Error \| null; mutation?: { isPending: boolean; error: Error \| null; reset(): void }; onConfirm(): void }`. Transitional: `onCancel` still accepted until WCR-11. | today's ConfirmDialog + `window.confirm`. `mutation` supplies pending / error and is `reset()` whenever the dialog opens (drops the manual reset effects / `x.reset()` calls before `setOpen(true)`). The confirm button is a plain `Button` (**not** `AlertDialogAction`, which closes on click): the caller closes on success, so an error stays visible. Cancel is `AlertDialogCancel` and gets initial focus (Radix default = today's behaviour). |
| `MutationError` | `{ error: unknown; size?: 'sm' \| 'xs' \| '13'; prefix?: string; conflict?: string; unavailable?: string; detailed?: boolean; className? }` | the ~36 `{x.error && <p className="text-sm text-red-text">{x.error.message}</p>}` blocks. Renders nothing without an error; `role="alert"`; `detailed` renders `errorLines()` as a list (WebhookForm). |
| `RelativeTime` | `{ iso: string; now: number; format?: 'ago' \| 'short' \| 'compact'; tooltip?: boolean \| string; className? }` | `<time dateTime={iso}>` + `Tip` with `absoluteTime(iso)` (or the given string). D-13. |
| `LiveDot` | unchanged props (`state`, `title` → `label`, `emphasis`) | |
| `AgentDot` | `{ agent: Pick<Agent, 'lastSeenAt' \| 'staleAt'>; now: number; emphasis?: boolean }` | the 8 copies of `<LiveDot state={agentState(a, now)} title={agentStateTitle(a, now)} />` |
| `StatusBadge` | unchanged | now `<Badge tone={STATUS_STYLE[s].badge} semantic>` |
| `PageHeader` | `{ title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; className? }` | the `h1.text-2xl.font-bold.tracking-[-0.01em]` headers of Projects / Overview / Agents (Inbox's list header and ProjectHeader keep their own layout but reuse `pageTitleClass`) |
| `SectionCard` | `{ id?: string; title: ReactNode; headingId?: string; action?: ReactNode; intro?: ReactNode; padding?: 'md' \| 'lg'; className?; children }` | `settings/SettingsSection` (id + `scroll-mt-5`), MilestonesPanel, ProjectNotesPanel header, NotesPage messages card, metrics cards (`padding="md"` = `p-[18px]`, `lg` = `p-5`) |
| `FormField` | `{ id: string; label: ReactNode; hint?: ReactNode; error?: string; labelVariant?: 'default' \| 'strong'; className?; children }` | GeneralSection `Field` and the label+control pairs of NewTaskForm, NewProjectForm, MilestoneForm, TemplateForm, WebhookForm, ExportModal, GithubImportModal, AuthGate |
| `NameField` | `{ id; value; onChange(v: string); maxLength: number; placeholder?; error: unknown }` | name input with the inline 409 message (MilestoneForm, TemplateForm) |
| `NamedEntityForm` | `{ onSubmit(): void; submitLabel: string; canSubmit: boolean; pending: boolean; error: unknown; onBack(): void; deletion?: { title: string; description: ReactNode; mutation: MutationLike; onConfirm(): void }; children }` | the shared shell of MilestoneForm / TemplateForm: non-409 error, `Delete` (danger, opens its ConfirmDialog) · `Back` · submit |
| `EntityListSection<T extends { id: string }>` | `{ id?; title; intro?: ReactNode; newLabel: string; newVariant?: 'secondary' \| 'primary'; query: { data?: T[]; isPending: boolean; error: Error \| null }; emptyText: ReactNode; loadErrorTitle?: string; renderList(items: T[], edit: (item: T) => void): ReactNode; dialog: { title(target: 'new' \| T): string; wide?: boolean; render(item: T \| null, done: () => void): ReactNode }; className? }` | MilestonesPanel, TemplatesSection, WebhooksSection (SectionCard + loading / error / empty + list + edit dialog keyed by item id, `useEditDialog`) |
| `ShortcutsFooter` | `{ shortcuts: ReadonlyArray<FooterShortcut>; variant?: 'keycaps' \| 'text'; className? }` | projects/ShortcutsFooter (keycaps), inbox/ShortcutsFooter (`text`), ListPage `Shortcut` list (keycaps). The List footer's trailing "Drag a row to reorder" item is passed as an extra child. |
| `Breadcrumb`, `EmptyState`, `Loading`, `InlineText`, `Markdown`, `MarkdownText`, `MarkdownToggle`, `SortableList`, `DragHandle` | APIs unchanged | refactored internally: `Tip` instead of `title`, `Input` / `Textarea` / `Button`, `editorKeyDown` (InlineText), `ToggleGroup` (MarkdownToggle) |

### 8.3 New hooks (`src/hooks/`)

```ts
export function useDisclosure(initial = false): {
  open: boolean; onOpen(): void; onClose(): void; toggle(): void; setOpen(open: boolean): void;
  dialogProps: { open: boolean; onOpenChange(open: boolean): void };
};

export function useConfirm<T = true>(): {
  target: T | null; open: boolean;
  ask(...args: T extends true ? [] : [target: T]): void;
  close(): void;
  dialogProps: { open: boolean; onOpenChange(open: boolean): void };
};

export type EditTarget<T> = null | 'new' | T;
export function useEditDialog<T extends { id: string }>(): {
  target: EditTarget<T>; item: T | null; isNew: boolean; key: string;   // key = 'new' | item.id (remount the form)
  openNew(): void; openEdit(item: T): void; close(): void;
  dialogProps: { open: boolean; onOpenChange(open: boolean): void };
};

/** One URL search param as typed state (replace navigation by default); `default` removes the param. */
export function useSearchParamState<T extends string>(
  key: string,
  parse: (raw: string | null) => T,
  opts: { default: T; replace?: boolean },
): [T, (value: T) => void];

/** Scrolls to `location.hash` once `ready` (and on every hash change). */
export function useScrollToHash(ready = true): void;
```

`useDisclosure` sites: NotificationSettings, ShortcutHelp, ProjectLayout (New task), ExportSection, GithubSection
(import), AppShell (sheet), BoardPage / ListPage (archive), WebhookCard (deliveries log). `useConfirm` sites:
DeleteTaskButton, FooterActions, SubtaskList, TaskGithubControls (export, unlink), NoteHistory (restore),
MilestoneForm / TemplateForm (via NamedEntityForm), WebhookCard (delete), questions dismiss. `useEditDialog`:
EntityListSection. `useSearchParamState`: MetricsPage, TimelinePage (range), ProjectsPage (`new=1`), AgentsPage
(`state`). `useScrollToHash`: OverviewPage, SettingsPage.

### 8.4 `src/test/renderStatic.tsx`

```ts
export function renderStatic(
  ui: ReactElement,
  opts?: { route?: string; path?: string; queryClient?: QueryClient; data?: ReadonlyArray<readonly [QueryKey, unknown]> },
): string;
export function testQueryClient(data?: ReadonlyArray<readonly [QueryKey, unknown]>): QueryClient; // retry off, seeded
```

`path` wraps the element in `<Routes><Route path={path} element={ui} /></Routes>` (TaskPage / Settings / Milestones
tests use outlet routes today and may keep their own wrappers around `renderStatic`).

---

## 9. Dedupe list

| # | Duplication today | Resolution | WP |
|---|---|---|---|
| 1 | `Modal` + `useState(open)` wrapper in 9 places | `Dialog` + `useDisclosure` / `useEditDialog` | 6–10 |
| 2 | ConfirmDialog state + `reset()` choreography in 10 places, `window.confirm` in 2 | `ConfirmDialog` (`mutation` prop) + `useConfirm` | 6–10 |
| 3 | QuestionPrompt and inbox/QuestionDetail: answer / cancel mutations, busy, error, `errorText`, dismiss confirm | `questions/useQuestionActions.ts` + `questions/DismissQuestionDialog`; `QUESTION_CONFLICT_TEXT` in lib/errors | 7 |
| 4 | QuestionPrompt default variant + `task` prop (unused) | deleted; component renamed `QuestionCard` | 7 |
| 5 | MilestoneForm ≈ TemplateForm | `NamedEntityForm` + `NameField` (fields stay per entity) | 5 (create), 8 (adopt) |
| 6 | MilestonesPanel ≈ TemplatesSection (≈ WebhooksSection) | `EntityListSection` | 5, 8 |
| 7 | Two `ShortcutsFooter`s + ListPage `Shortcut` + ShortcutHelp `kbd` | `common/ShortcutsFooter` (`keycaps` / `text`) + `Keycap size="md"`; shortcut lists in `lib/shortcuts.ts` | 5, 7, 9, 10 |
| 8 | Two `TaskRow`s (+ TrashList's inner TaskRow / SubtaskRow, TaskStatusRow's inner SubtaskRow) | renamed `TaskListRow`, `OverviewTaskRow`, `TrashTaskRow`, `TrashSubtaskRow`, `SubtaskStatusRow` | 3 |
| 9 | ActivityTimeline rows duplicated in task/ActivityCard; helpers imported from a component | helpers → `lib/activity.ts`; ActivityCard renders `ActivityTimeline` inside a card | 2, 6 |
| 10 | Escape / Ctrl+Enter handling in 7 places | `lib/editorKeys.ts` `editorKeyDown` | 5, 6, 8, 10 |
| 11 | `<time title={toLocaleString}>` × 5, `title=` absolute time × 2 | `RelativeTime` (everywhere a relative time shows) | 5–10 |
| 12 | `{x.error && <p className="text-sm text-red-text">…}` ~36, `ApiError 409` checks × 5 | `MutationError`, `isConflict` / `errorMessage` | 5–10 |
| 13 | Dead: AgentChip, DependencyChips, settings/DodSection pass-through, `useInboxCount`, `METRICS_BAR_CLASSES`, `segmentedNextIndex` (after Tabs), `linkRows` export | deleted | 2, 3, 5, 8 |
| 14 | `RepoForm` in GithubImportModal and GithubSection | `github/RepoForm` (`allowClear` prop; the settings error copy "Expected owner/repo (or a github.com URL)." is used for both) | 8 |
| 15 | `useGithubStatus` + "refetch on mount" effect × 2 | `github/useFreshGithubStatus.ts` | 8 |
| 16 | Status colour maps × 8 (STATUS_TONES, COLUMN_TONES, STACK_PALETTES, METRICS_BAR_CLASSES, PropertyCard STATUS_TEXT/STATUS_DOT, SubtaskRow MARK_CLASSES, TaskSummaryCards GLYPHS, DependencyChips DOT) and `BOARD_STATUSES` = `METRICS_STATUS_ORDER` | `lib/status.ts` | 2 |
| 17 | 12 hand-built task paths, 3 inbox links, `taskHref` living in a component (imported by a hook) | `lib/hrefs.ts` | 2 |
| 18 | Formatters scattered (format, metrics, timeline, inbox, overview, Breadcrumb, ActivityTimeline) | `lib/format/` | 2 |
| 19 | ~25 `n === 1 ? '' : 's'` joins | `countLabel` / `plural` | owners |
| 20 | BoardPage ≈ ListPage: trash view block, "N of M tasks" line, "No tasks match these filters" + Clear | `tasks/TrashView`, `tasks/FilteredSummary` | 9 |
| 21 | MetricsPage ≈ TimelinePage: range state in `?range=` | `useSearchParamState` | 5, 9 |
| 22 | OverviewPage ≈ SettingsPage: scroll to hash effect | `useScrollToHash` | 5, 8, 10 |
| 23 | AgentsPage `currentTasks` = `lib/overview` `currentTaskByAgent` | delete local copy | 10 |
| 24 | Page `h1` header markup × 4 | `PageHeader` | 5, 10 |
| 25 | Section card shell (Settings sections, Milestones, Notes, Messages, Metrics cards) | `SectionCard` | 5, 8, 9, 10 |
| 26 | Label + control + hint + error pattern in 8 forms | `FormField` | 5, 6, 8, 9, 10 |
| 27 | `without(list, value)` + link unlink patch in FilesTable and SubtaskDetails | `removeLinkPatch(links, kind, value)` in `lib/links.ts` | 2, 6 |
| 28 | Task-page section heading (`h2` + `aria-labelledby`) × 5 | `task/TaskSection` | 6 |
| 29 | Agent dot + title × 8 | `common/AgentDot` | 5, owners |
| 30 | Ad-hoc button size strings (`${btn} px-2 py-0.5 text-xs`, `headerBtn`, `smallBtn`, `${btn} min-h-10 px-4`) and input width hacks (`input.replace(...)`) | Button `size`, Input `size` / `inline` | owners |
| 31 | Inline SVG icons in two components | `ui/Icon` | 5, 10 |
| 32 | Sidebar `navItemClass` ≈ SettingsNav item classes | `navItemVariants` | 5, 8, 10 |
| 33 | QueryClient + MemoryRouter setup in 9 test files | `src/test/renderStatic.tsx` | 5, owners |
| 34 | `lib/board` and `hooks/useProjectTasks` importing from `components/` | types / constants moved to `lib/` | 2 |

---

## 10. Tests

### 10.1 Rules

- Node environment, `renderToStaticMarkup` only. Tests move with their component (`Name/Name.test.tsx`); lib tests
  stay `lib/*.test.ts`.
- A multi-component test file is split per component (table 5); WCR-3 splits without changing assertions.
- Every assertion that stops making sense after a primitive swap is **replaced** in the same commit by an assertion
  of the same behaviour on the new markup. Deleting a case requires naming its replacement in the commit message.
- Run `pnpm --filter @awm/web typecheck && pnpm --filter @awm/web test` while working, the full `pnpm typecheck && pnpm test` before every merge.

### 10.2 What static markup shows after the swap

| Primitive | In static markup | Assert on |
|---|---|---|
| Dialog / AlertDialog / Sheet | closed: nothing (as today: `Modal` rendered an empty `<dialog>`); open: **nothing** either (Radix Portal mounts on the client only) | the trigger, and test the dialog body component directly (forms are separate components: MilestoneForm, TemplateForm, WebhookForm, NewTaskForm, NewProjectForm, ExportModal body) |
| Tooltip (`Tip`) | the trigger with `data-state="closed"` and `data-tip="<text>"` | `data-tip`; for dots / bars / icon buttons the `aria-label` |
| Select | `<button role="combobox" aria-expanded="false" …>` with the selected label (wrapper passes it as `SelectValue` children); no options, no hidden native `<select>` | trigger `id`, `aria-label`, label text, `data-placeholder` |
| Tabs (SegmentedControl) | `role="tablist"`, triggers `role="tab" aria-selected data-state="active\|inactive"`; **tabindex is not reliable** before hydration (Radix roving focus sets it in effects) | `aria-selected`, `data-state`; keyboard behaviour is Radix's (the `segmentedNextIndex` cases are deleted with the function) |
| Toggle / ToggleGroup | `aria-pressed` + `data-state="on\|off"` (Toggle); `role="radio" aria-checked` (ToggleGroup single) | those attributes |

### 10.3 Known assertion changes

| Test | Change |
|---|---|
| `ui/SegmentedControl` (ex ui.test) | tabindex assertions → `data-state`; `segTab` class assertions → `tabsTriggerVariants` |
| `ui/Badge`, `ui/Toggle` (ex ui.test) | `chipTone` / `pillOutline` assertions → `BADGE_TONE_CLASSES` / `toggleVariants` output |
| `common/LiveDot`, `overview/*` (`title="Idle"`, `title="Live"`) | → `aria-label="Idle"` |
| `pages/TaskPage` (`title="${task.id}"`, `title="Edit title and description"`) | → `data-tip=…` |
| `task/PropertyCard` (status select) | → combobox trigger with the label and the status text class |
| `lib/webhooks.test.ts` (`DELIVERY_STATUS_CLASSES`) | → `DELIVERY_STATUS_TONES` |
| `components/ActivityTimeline.test.ts` | moves to `lib/activity.test.ts` unchanged |

### 10.4 Guard tests (WCR-5)

`src/components/ui/noShadcnTokens.test.ts`: reads every `src/components/ui/**/*.tsx` with `node:fs` and fails on
`/\b(bg-background|text-foreground|text-muted-foreground|bg-popover|text-popover-foreground|ring-ring|border-input|bg-primary(?!-btn)|text-primary-foreground|bg-destructive|text-accent-foreground|bg-muted\b|animate-in|fade-in|zoom-in)/`.
WCR-11 adds `src/noLegacy.test.ts`: no `lib/ui` import, no `ui/Modal|Chip|OutlinePill` import, no `../` import in
`src/components` / `src/pages`, no lowercase JSX element with a `title=` attribute (`/<[a-z][\w-]*\s[^>]*\btitle=/`
on `.tsx` files, `<title>` excluded).

---

## 11. `useHotkeys` and clipboard with Radix portals (WCR-2)

Today `useHotkeys` treats "a dialog is open" as `document.querySelector('dialog[open]')`; `lib/clipboard.ts` appends its
fallback textarea to `dialog[open]` so the copy works inside a modal. Radix dialogs are `div[role=dialog]` portals
(`data-state="open"`), alert dialogs `role=alertdialog`, Select content `role=listbox`, Popover content `role=dialog`.

`lib/overlay.ts`:

```ts
/** Open Radix overlays (+ native dialogs until WCR-11 removes the last <dialog>). */
export const OPEN_OVERLAY_SELECTOR = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[role="listbox"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  'dialog[open]',
].join(',');
export function isOverlayOpen(root: Pick<ParentNode, 'querySelector'> = document): boolean;
/** The topmost open overlay element (last in document order), or null. */
export function topOverlay(root: Pick<ParentNode, 'querySelectorAll'> = document): HTMLElement | null;
```

- `useHotkeys`: `isDialogOpen` → `isOverlayOpen()` (keep the exported name `isDialogOpen` as an alias until WCR-11).
  Including `listbox` stops `j` / `k` / digits from firing while a Select is open and typeahead owns the keys.
  Escape: Radix closes the overlay in a capture listener on `document`; our `window` listener runs in the same
  dispatch while the overlay is still in the DOM, so `Escape` page bindings (ProjectsPage clear selection,
  TimelineChart clear session) stay suppressed — the same as with the native dialog.
- `lib/clipboard.ts`: `(topOverlay() ?? document.body).appendChild(area)` — Radix FocusScope would pull focus back
  from a textarea outside the dialog and the `execCommand('copy')` fallback would copy nothing.
- Tests (`lib/overlay.test.ts`): stub roots recording the selector / returning fake elements (no DOM in node).
- WCR-11 drops `'dialog[open]'` from the selector and the `isDialogOpen` alias.
- Manual check (WCR-5 and WCR-11): open a Select on the Board (agent filter) and press `j`; open the shortcut sheet
  with `?` and press `?` again (closes); press Esc in a dialog on the Projects page with a selected card (dialog closes,
  selection stays).

---

## 12. Risks

| # | Risk | Mitigation |
|---|---|---|
| R-1 | shadcn token names collide with AWM utilities (`bg-accent`, `text-muted`, `bg-muted`) → silent colour drift | D-1 + guard test 10.4 + restyle table 2.5 |
| R-2 | Radix Select throws on `value=""` | sentinel mapping inside `ui/Select` (8.1) + a test with an `''` option |
| R-3 | `SelectValue` is empty in static markup | wrapper passes the selected label as children |
| R-4 | Portalled content (dialog bodies, tooltip text, select options) never appears in static markup | 10.2: assert on triggers, `data-tip`, `aria-label`; test bodies as components |
| R-5 | Tooltip needs a provider (tests throw) | root `TooltipProvider` + `renderStatic` |
| R-6 | Tooltips on disabled buttons never open | `Tip wrap` (span with `tabIndex=0`) on triggers that can be disabled; review list in each domain WP |
| R-7 | Tooltip on the dnd-kit `DragHandle` (Slot merges `onPointerDown`) | Radix composes handlers; verify drag still starts on Board / List / Subtasks; if not, keep `aria-label` only and render the tip text in `sr-only` |
| R-8 | Hotkeys fire while a Radix overlay is open; clipboard fallback outside the focus trap | section 11 |
| R-9 | AlertDialog no longer closes on a backdrop click | Q-2; Esc / Cancel unchanged |
| R-10 | Radix modal scroll lock adds `padding-right` to `body` (scrollbar compensation) → page shifts by the scrollbar width when a dialog opens; the native dialog did not | accept (visible only with classic, non-overlay scrollbars); if the visual check (WCR-11) flags it, add `body[data-scroll-locked] { padding-right: 0 !important; }` to `index.css` |
| R-11 | Autofocus inside portalled dialogs (forms use `autoFocus`) | Radix FocusScope keeps an already-focused descendant; verify New task / New project / templates / milestones / webhook forms focus their first field; AlertDialog focuses Cancel |
| R-12 | tailwind-merge drops or keeps the wrong AWM class | `extendTailwindMerge` radius config + `lib/utils.test.ts` |
| R-13 | Bundle growth (Radix dialog, select, tabs, toggle, tooltip, slot, label) | measure `pnpm --filter @awm/web build` before (WCR-2) and after (WCR-11); budget +60 kB gzip total; lazy route chunks keep dnd-kit and markdown separate |
| R-14 | WCR-3 moves ~150 files; concurrent work on `main` in `packages/web` conflicts | WCR-3 runs alone; the integration branch merges `main` at WCR-11 (and earlier if `main` touches web); announce a web freeze on `main` during WCR-3 |
| R-15 | Parallel domain WPs need a change in a frozen shared file (ui / common / shared lib / hooks) | not allowed in the domain phase: add the need to the WP handoff `remaining`; additive one-line exports may be requested from the orchestrator, who applies them on the integration branch between merges |
| R-16 | Subtle visual drift (select chevron vs native arrow, tooltip look, dialog centring) | WCR-0 baseline screenshots; each domain WP compares its views; WCR-11 compares all, light + dark |

---

## 13. Work packages

### 13.1 Process (every WP)

1. Claim its AWM task (the orchestrator creates one task per WP with this section as description).
2. `git fetch && git worktree add -b wcr/<n>-<slug> .claude/worktrees/wcr-<n> origin/refactor/web-components`;
   `pnpm install`; `pnpm --filter @awm/shared build`.
3. Work only in the files the WP owns (globs below). A WP running **alone** (WCR-2, WCR-3, WCR-5, WCR-11) may make
   minimal fixes elsewhere to keep typecheck / tests green and lists them in its handoff.
4. Commit in small steps; `pnpm typecheck && pnpm test` green before merging.
5. Merge back: `git fetch && git rebase origin/refactor/web-components` (parallel WPs merge one after another; disjoint
   ownership means rebases are conflict-free), then fast-forward push to `refactor/web-components`; `add_links` with
   the SHAs; AWM handoff with `changed / files / remaining`.
6. Compare the WP's views with the WCR-0 baseline screenshots (light + dark) before finishing a domain WP.

Frozen during the domain phase (WCR-6 … WCR-10; owned by nobody, changed only by the orchestrator per R-15):
`src/components/ui/**`, `src/components/common/**`, `src/api/**`, `src/App.tsx`, `src/main.tsx`, `src/index.css`,
`src/test/**`, `src/hooks/{useConfirm,useDisclosure,useEditDialog,useSearchParamState,useScrollToHash,useHotkeys,useTick,useDebouncedValue,useScrollIntoViewWhen,useMarkdownRaw}.ts`,
`src/lib/{utils,tones,status,hrefs,errors,editorKeys,overlay,shortcuts,clipboard,markdown,ui}.ts`, `src/lib/format/**`.
Domain WPs may import components of other domains but must not change their public props.

### 13.2 Dependency graph

```
WCR-2 foundation
  ├─> WCR-3 restructure (moves) ──> WCR-5 primitives & shared ──┐
  └─> WCR-4 queries split ─────────────────────────────────────┤
                                                                ├─> WCR-6 task detail      ┐
                                                                ├─> WCR-7 inbox+questions  │
                                                                ├─> WCR-8 settings         ├─> WCR-11 cleanup + PR
                                                                ├─> WCR-9 tasks/board/…    │
                                                                └─> WCR-10 shell/…         ┘
```

WCR-3 and WCR-4 run in parallel. WCR-5 needs WCR-3 only (it does not touch `src/api`). WCR-6 … WCR-10 need WCR-4 and
WCR-5 and run in parallel.

### 13.3 Packages

#### WCR-2 — Foundation: alias, deps, `cn`, lib consolidation

- **Goal:** everything later packages build on, with no visual change: `@/` alias, shadcn deps + `components.json`,
  `cn()`, the consolidated lib modules (section 6), the overlay fix (section 11), lib→components inversions removed.
- **Owns:** `package.json`, `pnpm-lock.yaml`, `components.json` (new), `tsconfig.json`, `vite.config.ts`,
  `vitest.config.ts`, `src/lib/**` (all, incl. new `utils`, `tones`, `status`, `format/**`, `hrefs`, `errors`,
  `editorKeys`, `overlay`, `activity` + tests), `src/hooks/useHotkeys.ts`, `src/hooks/useInboxCount.ts` (delete), and
  **import / reference updates only** in any `src/components/**` and `src/pages/**` file that used a moved lib export
  (`statusLabel`, `timeAgo`, `taskHref`, `describeActivity`, `STACK_PALETTES`, `COLUMN_TONES`, `chipTone`, …). Runs alone.
- **Steps:** add deps (2.1); alias (2.3); `lib/utils.ts` (2.4); 6.1–6.8; move helpers out of components per table 5
  (`describeActivity` & co. → `lib/activity.ts` with its test; `taskHref`, `inboxQuestionHref`, `milestoneTasksHref`,
  `archivedTasksHref`, `trashHref` → `lib/hrefs.ts`; `TASK_SEARCH_ID`, `FilterCounts`, `FilterChange` →
  `lib/taskFilters.ts`; `linkRows`, `linkCountText` → `lib/links.ts`; `STACK_PALETTES`, `COLUMN_TONES`, `MARK*`,
  `NEXT`, `GLYPHS`, `STATUS_TEXT`, `STATUS_DOT` → `lib/status.ts`; `DotTone`/`DOT_TONES` → `lib/tones.ts`), leaving the
  components importing them from `lib/`. Record `pnpm --filter @awm/web build` chunk sizes in the handoff (R-13).
- **Acceptance:** typecheck + tests green; `rg "components/" src/lib src/hooks` → nothing; `src/lib/format.ts` is
  gone and `timeAgo`, `shortAgo`, `compactAgo`, `formatDuration`, `formatClock`, `formatDay`, `statusLabel` are each
  defined exactly once (`rg "export function <name>" src`); new lib modules each have a test; `lib/utils.test.ts` (2.4) and `lib/overlay.test.ts`
  pass; no `.tsx` markup changed except import lines and identifier renames.
- **Model:** opus.
- **As implemented (deviations / notes for later WPs):**
  - `ChipTone` and `chipTone()` stay in `lib/ui.ts` as transitional aliases of `BadgeTone` / `BADGE_TONE_CLASSES`
    (`lib/tones.ts`); `CHIP_TONES` is gone. Deleted with `lib/ui.ts` in WCR-11. `ui/Chip` still uses them.
  - `ui/Dot` no longer exports `DotTone` / `DOT_TONES` (now `lib/tones.ts` `DotTone` / `DOT_TONE_CLASSES`);
    `STACK_PALETTES` is gone (`StatusStackBar` reads `STATUS_STYLE[s].bar[palette]`); `COLUMN_TONES`,
    `BOARD_STATUSES`, `METRICS_STATUS_ORDER`, `METRICS_BAR_CLASSES`, `STATUS_TONES` are gone. `statusClasses(status)`
    lives in `lib/status.ts`.
  - The hand-built task / inbox paths (dedupe #17) are already replaced by `taskPath` / `taskHref` /
    `inboxQuestionHref` (also in `lib/notify.ts`, which uses `projectHref`), except in the dead `DependencyChips`
    (deleted by WCR-3).
  - `lib/format/text.ts`: `plural(n, singular, pluralForm?)` returns the word, `countLabel` the `"3 tasks"` form.
    `lib/links.ts` also exports the `LinkRow` type and `removeLinkPatch` (not adopted yet: WCR-6).
  - `editorKeyDown`'s `KeyLike` also accepts a top-level `isComposing` (DOM events), besides `nativeEvent.isComposing`.
  - `activityTone` keeps returning `neutral` for a move to `todo` (same colour as `STATUS_STYLE.todo.dot`; no test change).
  - Not done here, left to the domain WPs (files not frozen): `barTitle` → `lib/metrics.ts` and `laneKey` /
    `ActiveSession` → `lib/timeline.ts` (WCR-9); `QuestionPrompt`'s `errorText` → `errorMessage(err, { conflict:
    QUESTION_CONFLICT_TEXT })` (WCR-7). Created but not adopted yet: `editorKeyDown`, `errorMessage` / `isConflict` /
    `isUnavailable`, `absoluteTime` / `localClockTime`, `truncate`, `countLabel` / `plural`, `removeLinkPatch`.
  - Changed import lines use `@/…`; untouched import lines are still relative (WCR-3 rewrites them all).
  - Bundle (R-13), `pnpm --filter @awm/web build`: main `index` chunk 476.96 kB / 145.78 kB gzip before →
    479.77 kB / 146.58 kB after; CSS unchanged (65.47 kB / 24.64 kB gzip, same hash); TaskPage 48.42 → 47.90 kB,
    SettingsPage 46.86 → 46.89 kB, TaskChips 55.02 kB and Markdown 161.08 kB unchanged.

#### WCR-3 — Restructure: folder per component, `@/` imports, test splits, dead code

- **Goal:** the target tree of section 4 with the content unchanged: pure moves / renames / splits.
- **Owns:** `src/components/**`, `src/pages/**`, `src/App.tsx` (lazy import paths), `src/hooks/**` (import lines
  only), `src/lib/**` and `src/api/{client,keys,invalidate}.ts` (import lines only). **Not** `src/api/queries*`.
- **Steps:** apply tables 5.1–5.3 (folders, `index.ts`, renames `TaskRow`→`TaskListRow`, overview `TaskRow`→
  `OverviewTaskRow`, `TaskRowList`→`OverviewTaskList`, `QuestionPrompt`→`QuestionCard`, `TokenGate.tsx`→
  `AuthGate/`, inner `TaskRow`/`SubtaskRow` renames; private files per D-16; TaskPage split into the `task/*`
  components named in 5.3 with props threaded unchanged); move `SettingsSection` to `common/SectionCard` keeping the
  `SettingsSection` export name as an alias; split every multi-component test (5.1–5.3) without changing assertions;
  rewrite all imports to `@/…` (D-14); delete `AgentChip`, `DependencyChips`, `ui/index.ts`; delete the dead
  QuestionPrompt default variant only if it is a pure deletion (else leave to WCR-7).
- **Acceptance:** typecheck + tests green with the same test count or more (splits) — list before/after counts in the
  handoff; `rg "from '\.\./" src/components src/pages` → nothing; every folder under `src/components/*/` and
  `src/pages/**` has `index.ts`; no file directly under `src/components/` or `src/pages/`; `git diff -M` shows renames
  for moved files (similarity ≥ 80 %); app starts (`pnpm dev`) and the routes render.
- **Model:** sonnet.
- **As implemented (deviations / notes for later WPs):**
  - Done: every file of tables 5.1 to 5.3 moved to its folder; `index.ts` is `export * from './Name'` (explicit lists
    only where private files re-export public helpers: `TaskChips`, `MilestoneForm`, `SettingsNav`, `ProjectLayout`,
    `TaskStatusRow`); renames `TaskListRow`, `OverviewTaskRow`, `OverviewTaskList`, `QuestionCard`, `AuthGate`
    (`TokenForm` + `login.ts` private); `AgentChip`, `DependencyChips`, `ui/index.ts` deleted; the QuestionCard
    default variant and its `task` prop were a pure deletion and are gone (only the card variant was used).
    All imports are `@/`; inside a folder `./x`; `src/api/queries.ts` was left to WCR-4.
  - Splits: `Loading`, `KanbanItem`, `DragHandle` (+ `HandleContext`, `DragHandleProvider`, `HandleProps`),
    `MarkdownToggle`, `MessageItem`, `NeedsInputBadge`, `DeleteTaskButton`, `SearchBox`, `RepoForm` (import modal one;
    `GithubSection` keeps its own private copy until WCR-8), `Brand`, `NewProjectForm`, and from TaskPage:
    `TaskDetail` (was `TaskBody`; its `TaskDetail` type from shared is imported as `TaskDetailData`), `TaskHeading`,
    `TaskFlags`, `TaskGithubControls`, `TaskQuestions`, `DeletedTaskBanner` (owns the restore mutation),
    `OrphanedTaskBanner` (props `task, now, pending, onUnassign`). `DefinitionOfDoneCard` merged into `DodSection`;
    `problemOf` is `DodSection/dodProblem.ts` (`dodProblem`, +4 tests). `SettingsSection` is now `common/SectionCard`
    (`SectionCard` + the `SettingsSection` alias).
  - Private files (D-16): `LinkChip`, `AddLinksForm`, `NoteVersionItem` (+ `smallBtn.ts`), `SubtaskDetails`,
    `DodChecklist`, `AppendNoteRow`, `AddSubtaskRow`, `PropertyRow`, `TaskLink`, `ExportBody`, `download.ts`,
    `KanbanBoard/dnd.ts`, `DeliveryEnvelope`, `RecentDeliveries`, `StatusLegend`, `SubtaskStatusRow` (+ `rowGrid.ts`,
    `barTitle.ts`), `TimelineMarker` / `TimelineLane` (+ `types.ts` with `Win`, `ActiveSession`, `laneKey`),
    `AgentPresence` (+ `staleLast`), `AgentMeta`, `milestoneProgressText.ts`, `SettingsNav/sections.ts`,
    `ProjectLayout/useProjectLayout.ts`, `TrashTaskRow` / `TrashSubtaskRow`, `TaskCardFooter`, `MilestoneNamesContext.ts`,
    `waitingOn.ts`, `IssuePicker` / `IssueRow` / `ImportResult` / `ImportBody`.
  - Not done (content refactors, left to the domain WPs that own them): `NotificationSettings` (`BellIcon` stays,
    `Check` stays inline), `MobileNavSheet`, `MetricsTiles`, `ProjectActivityPanel`, `TimelineLegend` (the page-local
    `Legend` stays), the ListPage `Shortcut` footer, `navItemClass` / `FooterShortcut` moves, `barTitle` / `laneKey` /
    `ActiveSession` / `staleLast` still live in component folders (WCR-9 / WCR-10 move them to `lib/`).
    `pages/project/` has no `index.ts` (it is a grouping folder, not a page).
  - Tests: split as planned (`ui.test` into 9 files: the `Chip` cases are in `ui/Chip/`, `OutlinePill` cases in
    `ui/OutlinePill/` because `Badge` / `Toggle` do not exist yet; WCR-5 renames them). Shared fixtures are copied into
    each split file. Web tests: 362 before, 366 after (4 new `dodProblem` tests), files 57 to 79. Assertions unchanged.
  - Moves whose content was split show as delete + add in `git diff -M` (similarity below 80 %); pure moves are renames.
  - Bundle (R-13): main chunk 479.77 kB to 479.66 kB; no visual or behaviour change.

#### WCR-4 — Split `api/queries.ts`

- **Goal / owns / acceptance:** section 7 and table 5.4. Owns `src/api/queries.ts` (delete) and `src/api/queries/**`.
- **Model:** sonnet.
- **As implemented:** `invalidation.ts` exports `invalidateTask`, `invalidateSubtask`, `invalidateTemplates`, `invalidateMilestones`,
  `invalidateQuestion`, `invalidateWebhooks` (internal, not in `index.ts`). `questions.ts` imports `useProjects` from `./projects`
  (via `@/api/queries/projects`). New modules import `@/api/client`, `@/api/keys`, `@/api/invalidate` and `@/lib/*`.

#### WCR-5 — UI primitives, shared components, shared hooks

- **Goal:** the shadcn primitives (8.1), the common components (8.2), the hooks (8.3), the test helper (8.4), the
  root `TooltipProvider`, shims so every existing call site keeps working on Radix, and the guard test (10.4).
- **Owns:** `src/components/ui/**`, `src/components/common/**`, `src/hooks/{useDisclosure,useConfirm,useEditDialog,useSearchParamState,useScrollToHash}.ts`
  (+ tests), `src/test/**`, `src/App.tsx`, `src/main.tsx`, `src/index.css` (only if needed), `src/lib/shortcuts.ts`
  (footer lists). Runs alone (WCR-4 may still be running: no overlap).
- **Steps:** copy + restyle shadcn sources (2.5) for Button, Input, Textarea, Label, Card, Badge, Dialog, AlertDialog,
  Sheet, Select, Tabs, Toggle, ToggleGroup, Tooltip, Popover; build Icon, MultiSelect (Q-1), NavItem; reimplement `Modal`, `Chip`,
  `OutlinePill`, `SegmentedControl`, `ConfirmDialog` on them with their current props; refactor the `common/`
  components (Tip, Input, Button, `editorKeyDown` in InlineText, ToggleGroup in MarkdownToggle); create
  `MutationError`, `RelativeTime`, `AgentDot`, `PageHeader`, `SectionCard` (+ `SettingsSection` alias),
  `FormField`, `NameField`, `NamedEntityForm`, `EntityListSection`, `ShortcutsFooter` (both variants); Dot `label`.
  Tests for every new primitive / component (variants, sentinel mapping, `data-tip`, empty error → nothing, etc.).
  Fix tests elsewhere that break because of the shims (10.3) and list them.
- **Acceptance:** typecheck + tests green; guard test passes; every dialog in the app opens, traps focus and closes on
  Esc (manual: New task, New project, shortcuts, notifications, templates, milestones, webhooks, export, GitHub import,
  every confirm); section 11 manual checks pass; visual check of a dialog, a confirm and the segmented controls against
  WCR-0 (light + dark).
- **Model:** opus.
- **As implemented (deviations / notes for later WPs):**
  - **Primitive cheat-sheet** (`@/components/ui/<Name>`; every folder has an `index.ts`; tests next to each show the
    static markup to assert on):

    | Import | Use |
    |---|---|
    | `Button`, `buttonVariants` | `<Button variant="primary" size="sm">`; variants `secondary` (default) `primary` `danger` `purple` `ghostPurple` `link` `icon` `subtle`; sizes `default` `sm` `xs` `lg`; `type="button"` by default; `asChild` for `<Link>`; `buttonVariants({ variant, size, className })` returns the class string |
    | `Input`, `Textarea`, `inputVariants` | `mono`, `size` (`default` `sm` `xs`), `inline` (`w-auto`); the native `size` attribute is `htmlSize` |
    | `Label`, `labelVariants` | `variant`: `default` (= `lib/ui` `label`), `strong`, `inline` |
    | `Card`, `cardVariants` | `<Card as="section" radius="board">`; `cardVariants()` = `card`, `{ radius: 'board' }` = `cardBoard` |
    | `Badge`, `badgeVariants` | `<Badge tone="green" semantic mono tip="...">` (replaces `Chip`; `tip` replaces `title`) |
    | `Tip`, `TooltipProvider`, `Tooltip*` | `<Tip content="text">{oneElement}</Tip>` replaces `title=`; `wrap` for triggers that can be disabled; empty content = no tooltip; string content also sets `data-tip` (assert on it). Works without a provider (falls back to a local one), but App and `renderStatic` provide it |
    | `Dialog`, `DialogContent`, `DialogTrigger`, `DialogClose` | `<Dialog {...d.dialogProps}><DialogContent title="New task" size="wide">body</DialogContent></Dialog>`; `hideClose`, `description` (sr-only). Focus returns to the element focused before opening (`useReturnFocus`), so no `DialogTrigger` is needed |
    | `AlertDialog`, `AlertDialogContent`, `AlertDialogCancel`, `AlertDialogAction` | low level; use `common/ConfirmDialog` for confirmations |
    | `Sheet`, `SheetContent`, `SheetClose` | `<SheetContent side="left" title="Navigation">` (WCR-10 mobile nav) |
    | `Select`, `SelectOption`, low-level `SelectRoot` / `SelectTrigger` / `SelectContent` / `SelectItem` / ..., `selectTriggerVariants` | `<Select id aria-label value onValueChange options={[{ value: '', label: 'Agent: all' }, ...]} variant="input/button/link" size="sm" placeholder />`; `''` values are fine (sentinel mapping); the trigger shows the selected label in static markup (`role="combobox"`) |
    | `MultiSelect`, `multiSelectSummary` | Q-1, see 8.1. `<MultiSelect id="nt-deps" aria-label="Blocked by" options value onValueChange noun="task" placeholder="None" />` |
    | `Popover`, `PopoverTrigger`, `PopoverContent`, `popoverPanelClass` | generic floating panel |
    | `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent`, `tabsListVariants`, `tabsTriggerVariants` | `variant` `segmented` / `underline`; `tabsTriggerVariants({ variant: 'underline', active })` for ProjectTabs links (D-6). State classes are explicit (`active`) or follow `aria-selected`, never `data-state` (a `Tip` around a trigger overwrites `data-state`) |
    | `Toggle`, `toggleVariants` | controlled only: `<Toggle pressed={x} onPressedChange={...} variant="pill/button/chip" tone="neutral/purple">` |
    | `ToggleGroup`, `ToggleGroupItem` | controlled: `type="single"` (`role="radiogroup"`, items `role="radio" aria-checked`; re-clicking the active item keeps it) or `type="multiple"` (items `aria-pressed`); `variant` `segment` / `chip` |
    | `Icon` | `<Icon name="chevron-down/check/bell/bell-off/menu/close" className="size-5" />` |
    | `navItemVariants` | `navItemVariants({ active, tone: 'accent' / 'neutral' })` (Sidebar / SettingsNav links) |
    | `Keycap` | `size="md"` = the ShortcutHelp key |
    | `Dot`, `StatusStackBar` | `label` (named image + tooltip) replaces `title` (`title` still accepted until WCR-11) |

    `@/components/common/<Name>`: `ConfirmDialog` (`open`, `onOpenChange`, `mutation` = a `useMutation()` result,
    reset on open; `onCancel` / `pending` / `error` still accepted), `MutationError` (`error`, `size`, `prefix`,
    `conflict`, `unavailable`, `detailed`), `RelativeTime` (`iso`, `now`, `format="ago|short|compact"`, `tooltip`),
    `AgentDot` (`agent`, `now`, `emphasis`), `LiveDot` (`label`; `title` alias), `PageHeader` (`title`, `subtitle`,
    `actions`, `align="center|end"`; `pageTitleClass`), `SectionCard` (`id?`, `headingId?`, `padding="md|lg"`;
    `SettingsSection` alias), `FormField` (`id`, `label`, `hint`, `error` → `<id>-error`, `labelVariant`),
    `NameField` (shows a 409 inline), `NamedEntityForm` (`deletion.onConfirm(close)`), `EntityListSection`,
    `ShortcutsFooter` (`shortcuts` from `lib/shortcuts`: `PROJECTS_SHORTCUTS`, `LIST_SHORTCUTS`, `INBOX_SHORTCUTS`;
    `variant="keycaps|text"`; extra `<li>` children; `shortcuts` still defaults to the Projects list until WCR-10
    passes it), `Breadcrumb` (item `tip`; `title` alias), `DragHandle` (`tip`; `title` alias). Hooks:
    `useDisclosure`, `useConfirm<T>()` (`ask(target)`, `target`, `close`, `dialogProps`), `useEditDialog<T>()`,
    `useSearchParamState(key, parse, { default, replace })`, `useScrollToHash(ready)`. Tests: `renderStatic(ui,
    { route, path, data })` / `testQueryClient(data)` from `@/test/renderStatic`.
  - **Class merging changes the look of overrides (read before migrating a call site).** `lib/ui.ts` strings were
    joined with a template literal, so when an extra class conflicted with the base, the one **later in the
    generated CSS** won, not the later one in the string. The primitives merge with `cn()` (tailwind-merge), so the
    extra class now wins. These overrides never took effect and would change the look once moved onto a primitive;
    drop them to stay 1:1 (or keep the change only if the WCR-0 comparison accepts it):

    | File | Today | Ineffective extras |
    |---|---|---|
    | `github/GithubImportModal/IssuePicker.tsx:54` | `${input} w-auto` | `w-auto` (loses to `w-full`) |
    | `milestones/MilestoneForm/MilestoneForm.tsx:92` | `${input} w-auto` | `w-auto` |
    | `notes/ProjectNotesPanel/ProjectNotesPanel.tsx:13` | `${btn} px-3 py-1.5` (`headerBtn`) | `py-1.5` (loses to `py-[7px]`) |
    | `notes/ProjectNotesPanel/ProjectNotesPanel.tsx:15` | `${btnPrimary} min-h-0 px-3 py-1.5` | `min-h-0`, `px-3`, `py-1.5` (lose to `min-h-9 px-3.5 py-2`) |
    | `notes/ProjectNotesPanel/ProjectNotesPanel.tsx:182,187` | `${btn} px-2 py-0.5 text-xs` | all three (lose to `px-3 py-[7px] text-[13px]`) |
    | `settings/DeliveryLog/DeliveryLog.tsx:33` | `${input} w-auto` | `w-auto` |
    | `settings/DeliveryLog/DeliveryLog.tsx:94` | `${btn} px-2 py-0.5 text-xs` | all three |
    | `task/FooterActions/FooterActions.tsx:41,50` | `${btn}` / `${btnDanger} px-3.5 py-2` | `py-2` (loses to `py-[7px]`; `px-3.5` does win) |
    | `task/PropertyCard/PropertyCard.tsx:69,131,178` | `${input} w-auto py-1.5 ...` / `py-1 ...` | `w-auto`, `py-1` / `py-1.5` (lose to `w-full py-2`) |
    | `task/PropertyCard/PropertyCard.tsx:150` | `${btnLink} text-xs` | `text-xs` (loses to `text-[13px]`) |
    | `task/SubtaskRow/SubtaskRow.tsx:125` | `${input} w-auto py-1 text-xs` | `w-auto`, `py-1` |
    | `task/SubtaskRow` (`InlineText inputClassName="py-0.5"`) | input + `py-0.5` | `py-0.5` (InlineText keeps a plain join so it stays 1:1) |
    | `task/TaskEditForm/TaskEditForm.tsx:58` | `${input} text-lg font-semibold` | `text-lg` (loses to `text-sm`) |
    | `task/TaskGithubControls/TaskGithubControls.tsx:32,57` | `${btnLink} text-xs` | `text-xs` |
    | `questions/QuestionsBanner` (`<Chip className="px-2.5 py-0.5">`) | chip + `px-2.5 py-0.5` | `py-0.5` (loses to `py-px`; `px-2.5` wins) |

    Found by comparing class positions in the built CSS (`pnpm --filter @awm/web build`, then the index of
    `.<class>{` in `dist/assets/index-*.css`: higher index wins). Only the `${btn…}` / `${input…}` / `${card…}` /
    `${label}` template literals were scanned; other hand-joined strings may hide more.
  - Shims keep today's markup exactly: `Chip` joins `badgeVariants()` + `className` with `clsx` (no merge), `Modal`
    is `Dialog` + `DialogContent`, `OutlinePill` is `Toggle variant="pill"` (identical class string),
    `SegmentedControl` is `Tabs asChild` + `TabsList` (no extra wrapper element; `segmentedNextIndex` deleted, Radix
    owns the arrow keys). Their `title` props now render a `Tip`.
  - `Badge mono` adds `leading-4` (tailwind-merge drops `text-xs`, whose 16px line the old chip kept).
  - Dialog box: positioned like a native modal `<dialog>` (`fixed inset-0 m-auto h-fit`), not `translate(-50%)`, so
    text stays on whole pixels. Dialog / AlertDialog / Sheet return focus to the previously focused element
    (`useReturnFocus`, exported from `ui/Dialog`); without it focus fell to `<body>` because most dialogs have no
    `DialogTrigger`.
  - `MarkdownToggle` is a single `ToggleGroup`: `role="radiogroup"` with `role="radio" aria-checked` items (was
    `role="group"` + `aria-pressed`). `InlineText` uses `editorKeyDown` (single line: Enter saves except with Shift /
    during IME composition), `Tip` for "Click to edit" / "Edit"; `Breadcrumb`, `DragHandle`, `LiveDot`, `Dot`,
    `StatusStackBar` use `Tip` (+ `aria-label` / `role="img"` for dots and bars). Drag still works through the `Tip`
    on `DragHandle` (pointer and keyboard checked on the List).
  - Native checkboxes stay native (D-9): `MultiSelect` uses them; no `ui/Checkbox` was added.
  - Tests changed outside the owned folders (10.3): `pages/TaskPage/TaskPage.test.tsx` (`title="<id>"` →
    `data-tip`), `overview/OverviewTaskList` and `overview/OverviewTaskRow` tests (`title="Idle|Live"` →
    `aria-label`). Chip / OutlinePill cases moved to `ui/Badge` / `ui/Toggle` tests (the shims keep a small test
    each); the `segmentedNextIndex` cases are replaced by `aria-selected` assertions. Web tests 366 → 463.
  - Visual check (`~/.awm/refactor-screens`, all 23 views × light/dark, captured at the same time from this branch and
    from WCR-3 to rule out live data): 0 px difference except the New project dialog, whose Name input now shows its
    focus ring: React `autoFocus` used to be overridden by `showModal()` focusing the `x`; Radix keeps it (R-11).
    Interaction checks passed: every dialog opens and closes on Esc (New task, New project, shortcuts `?` / `?`,
    notifications, templates, milestones, webhooks, export, archive), Esc in the New project dialog keeps the
    Projects selection, a click outside closes a Dialog but not a ConfirmDialog (Cancel focused, focus back on the
    opener), segmented arrow keys, tooltips open on hover; no console errors. The GitHub import button was disabled
    (GitHub not configured) and no Select is on screen yet, so the Select hotkey check of section 11 moves to WCR-9.
  - Bundle (R-13): main chunk 455.1 kB / 140.5 kB gzip before → 561.0 kB / 176.3 kB gzip (+36 kB gzip: Radix Dialog,
    AlertDialog, Tooltip with floating-ui, Tabs, Toggle, ToggleGroup, focus scope / scroll lock); CSS 65.4 → 67.5 kB.
    `Select`, `Popover` and `MultiSelect` are not imported by any page yet.

#### WCR-6 — Task detail (`components/task`, TaskPage)

- **Owns:** `src/components/task/**`, `src/pages/TaskPage/**`, `src/lib/{taskEdit,noteHistory,links}.ts` (+ tests).
- **Scope:** TaskDetail / TaskHeading / TaskFlags / TaskGithubControls / TaskQuestions / DeletedTaskBanner /
  OrphanedTaskBanner (from the WCR-3 split) cleaned up; `TaskSection` (#28) used by ActivityCard, FilesTable,
  HandoffDodSection, NotesSection, SubtaskList; ActivityCard → `ActivityTimeline` (#9); confirms → `useConfirm` +
  `ConfirmDialog mutation` (FooterActions, SubtaskList, TaskGithubControls × 2, NoteHistory); Selects: SubtaskRow
  status, PropertyCard status / milestone, "Add dependency" as `variant="link"` Select (drops `addingDep` state);
  `editorKeyDown` in NotesEditor / TaskEditForm; `removeLinkPatch` (#27); `RelativeTime`, `AgentDot`, `Tip`,
  `MutationError`, Button / Input / Textarea / Label / Card everywhere; NotesEditor `buttonClassName` prop →
  `buttonVariant` / `buttonSize`; `lib/status` maps in SubtaskRow / PropertyCard; `countLabel`.
- **Acceptance:** typecheck + tests green (PropertyCard, FooterActions, TaskEditForm, TaskPage tests updated per
  10.3); no `lib/ui` import, no `Modal` / `Chip` / old `ConfirmDialog` `onCancel` use, no DOM `title=` in owned files;
  TaskPage.tsx ≤ 60 lines; task page (open, done, trashed, orphaned, with a question) matches WCR-0.
- **Model:** opus.
- **As implemented (deviations / notes for later WPs):**
  - Done per scope: `TaskSection` (Activity, Files, Handoff, Notes, Subtasks; `actions` + `headerClassName`),
    ActivityCard = `Card` + `ActivityTimeline`; `useConfirm` + `ConfirmDialog mutation` in FooterActions (the trash
    mutation is passed as `trash`, `trashPending` / `trashError` props gone), SubtaskList, TaskGithubControls (× 2),
    NoteHistory; Selects for PropertyCard status / milestone, SubtaskDetails status and "Add dependency"
    (`variant="link"`, `addingDep` state gone); `editorKeyDown` in NotesEditor / TaskEditForm; `removeLinkPatch`;
    `RelativeTime` (Updated, archived chip, orphaned banner, handoff, note versions), `AgentDot`, `Tip`,
    `MutationError`, `Badge`, Button / Input / Textarea / Label / Card / `FormField`. No `lib/ui`, `Modal`, `Chip`,
    `onCancel` or DOM `title=` left in `components/task` / `pages/TaskPage`.
  - Dead code deleted: the SubtaskRow `default` variant (only `checkbox` was used; prop `variant` gone), with it the
    LinkList `chips` variant and `LinkChip` (LinkList is the table only), NoteHistory `className`, `smallBtn.ts`.
  - **NotesEditor** is the open editor only (`notes`, `onSave`, `onClose`, `pending`, `error`, `idPrefix`): the
    built-in "Edit notes" button was only used by SubtaskDetails, which now renders its own
    `Button variant="subtle"` (instead of the spec's `buttonVariant` / `buttonSize` props).
  - New in the domain: `task/RemoveButton` (the red-on-hover `x` of link rows and dependencies), `task/QuickAddForm`
    (Add a subtask / Append a note), private `PropertyCard/{AssigneeValue,BlockedByValue}`,
    `SubtaskRow/{SubtaskCommit,SubtaskDetails}` (details = status / trash toolbar + notes + links),
    `LinkList/LinkRowItem`, `NoteHistory/{SmallButton,useCopyFeedback}`, `task/statusOptions.ts`,
    `task/linkLeading.ts`. Libs: `parseLinkInput` (lib/links), `normalizeNotes` (lib/taskEdit), both tested.
  - **Class-merge finding (for WCR-11 and the other domains):** the WCR-5 table calls `${btnLink} text-xs` dead,
    but `text-xs` only lost the *font size* to `text-[13px]`; its line height (`calc(1/0.75)`, 17.33px) still
    applied. Likewise `Input size="sm"` / `className="text-[13px]"` now drop `text-sm` and with it the 20px line the
    13px input kept (34.19 instead of 34.56px). Kept 1:1 with explicit classes: `XS_LEADING` on "Add dependency",
    "Create GitHub issue", "Unlink"; `leading-[calc(1.25/0.875)]` on the Add-a-subtask input; `leading-normal` on
    the subtask status Select (the native select had `line-height: normal`, 36px). A primitive-level fix (e.g. the
    `sm` input size keeping the line height) belongs to `ui/Input` (frozen here).
  - Visual check (`~/.awm/refactor-screens`, views task / task-edit / task-trash-confirm + subtask details and notes
    history, light + dark, layout boxes compared with `getBoundingClientRect` against the pre-change tree): element
    geometry identical except the Select triggers: the chevron icon and a ~3px smaller text inset than the native
    select (accepted "select chevron"), and the subtask status trigger hugs the selected label (74px for "Done")
    where the native select was as wide as its longest option (102px). Other pixel diffs were live data
    (relative times, agent count).

#### WCR-7 — Inbox + questions

- **Owns:** `src/components/inbox/**`, `src/components/questions/**`, `src/pages/InboxPage/**`, `src/lib/inbox.ts` (+ test).
- **Scope:** `questions/useQuestionActions.ts` + `DismissQuestionDialog` (#3) used by QuestionCard and QuestionDetail
  (no `window.confirm` left); QuestionCard = card variant only (#4); delete `inbox/ShortcutsFooter` → `ShortcutsFooter
  variant="text"` with `INBOX_SHORTCUTS` (#7); QuestionListRow / QuestionDetail / QuestionHistory → `RelativeTime`,
  `AgentDot`; QuestionsBanner → `Badge`, `Button asChild variant="ghostPurple"`, `Tip`, `inboxQuestionHref` from
  `lib/hrefs` (test updated); Buttons / Textarea / Label `strong` / Card / `MutationError`.
- **Acceptance:** typecheck + tests green (InboxPage, OptionButtons, QuestionsBanner); a test for
  `useQuestionActions`' pure parts (trim, busy gating, conflict text) via a pure helper; Inbox (open, answered, empty,
  filtered) and the task-page question card match WCR-0; dismiss asks via the AlertDialog.
- **Model:** sonnet.

- **As implemented:** `questions/questionActions.ts` (pure `answerToSend`, `questionErrorMessage`, `DISMISS_QUESTION_TEXT`, +test), `useQuestionActions(question)` returns `{ answer, cancel, busy, send(value, onSuccess), dismiss }` (`dismiss` = `useConfirm`), `DismissQuestionDialog` (ConfirmDialog with the cancel mutation; a dismiss error shows in the dialog, only answer errors stay inline). `inbox/ShortcutsFooter` deleted. Kept from `lib/ui`: `eyebrow`, `selectedInset` (no primitive yet). QuestionCard option buttons keep their own class string. QuestionsBanner `py-0.5` override dropped (dead). Inbox had 0 open questions during the visual check, so only the list pane / empty state were compared (footer differs by ~40 anti-aliasing pixels).
#### WCR-8 — Settings, milestones, GitHub

- **Owns:** `src/components/settings/**`, `src/components/milestones/**`, `src/components/github/**`,
  `src/pages/project/SettingsPage/**`, `src/pages/project/MilestonesPage/**`,
  `src/lib/{settings,webhooks,github,changelog}.ts` (+ tests).
- **Scope:** `SectionCard` for every section (drop the `SettingsSection` alias usage) and MilestonesPanel (#25);
  `EntityListSection` for Milestones, Templates, Webhooks (#6); `NamedEntityForm` + `NameField` for MilestoneForm /
  TemplateForm (#5); DodSection absorbs DefinitionOfDoneCard with `dodProblem.ts` + test and `editorKeyDown`;
  `github/RepoForm` + `useFreshGithubStatus` (#14, #15); Selects: DeliveryLog status, GithubImportModal state,
  WebhookForm format; WebhookForm status chips → `ToggleGroup type="multiple" variant="chip"`; `MutationError
  detailed`; DeliveryStatusChip → Badge (`DELIVERY_STATUS_CLASSES` removed); WebhookCard confirm → `useConfirm`,
  retry → Button `xs`; ExportModal / GithubImportModal → Dialog; ExportSection / GithubSection → `useDisclosure`;
  GeneralSection `Field` → `FormField`; SettingsNav → `navItemVariants`; SettingsPage → `useScrollToHash`; `Tip`,
  `RelativeTime` everywhere.
- **Acceptance:** typecheck + tests green (SettingsPage, MilestonesPage, MilestoneForm, GeneralSection, lib tests);
  owned files free of `lib/ui`, `Modal`, `Chip`, DOM `title=`; Settings (every section, a disabled webhook, the
  webhook form, GitHub import) and Milestones match WCR-0.
- **Model:** opus.
- **As implemented (deviations / notes):**
  - Milestones / Templates / Webhooks are `EntityListSection`s (the Milestones card keeps `headingId="h-milestones"`,
    `className="min-w-0 max-w-[860px]"`; Webhooks `newVariant="primary"`, wide dialog). A webhook **load** error is
    now the red `MutationError` line ("Could not load webhooks: ...") instead of the dashed `EmptyState` box.
    `MilestoneForm` / `TemplateForm` are `NamedEntityForm` + `NameField` + `FormField`; private `MilestoneRow`.
  - `WebhookForm` split (D-16): `EventsField`, `StatusFilterField` (`ToggleGroup type="multiple" variant="chip"`),
    `SecretField`, `HeadersField` (+ `fieldProps.ts`); Format is a `Select`; server errors `MutationError detailed`
    (its list is `list-disc pl-5`, the old one `list-inside`: error state only). `WebhookCard`: `useConfirm`,
    `useDisclosure` (deliveries log), `Badge`, `Tip` (re-enable `wrap`), `MutationError`; private `TestResult`.
    `DeliveryLog`: status `Select`, private `DeliveryRow` (`Badge tone={DELIVERY_STATUS_TONES[s]}`,
    `RelativeTime`, `localClockTime`); `DeliveryStatusChip` and `DELIVERY_STATUS_CLASSES` deleted.
  - Dead overrides dropped to stay 1:1: DeliveryLog Retry is a default-size `Button` (not `xs`: the old
    `px-2 py-0.5 text-xs` never applied), the DeliveryLog / IssuePicker selects and the milestone due date stay
    full width (`w-auto` never applied).
  - `github/RepoForm` is the single editor (`allowClear`, `onDone?`): the import dialog now uses the Settings look
    (strong label, `mono` 12px input `max-w-sm`, "Expected owner/repo (or a github.com URL).", Save disabled while
    unchanged). `github/useFreshGithubStatus.ts` replaces both refetch-on-mount effects. `IssuePicker` split:
    private `IssueFilters` (state `Select`, labels `Input`, Refresh).
  - `ExportModal` / `GithubImportModal` take `open` + `onOpenChange` (spread `useDisclosure().dialogProps`); bodies
    mount only while open (Radix portal), as before.
  - `GeneralSection.test.tsx` moved into its folder (`renderStatic`; label assertions are regexes since Radix
    `Label` puts `class` before `for`). New tests: TemplateForm, TemplatesSection, WebhookForm, WebhookCard,
    DeliveryLog, RepoForm; MilestoneForm test on `renderStatic`. Web tests 463 → 475.
  - Visual check: settings-* (6), settings-export-modal, milestones × light/dark: only live-data diffs. Extra
    states with mocked API data (webhook cards incl. a server-disabled one, deliveries log, add / edit webhook,
    templates list / new / edit, new milestone, GitHub section / Change / import dialog, DoD editor): 0 px except
    the native select → Radix trigger (chevron; the content-sized "State" trigger is ~8px narrower).
  - Not done here (frozen files, WCR-11): delete the `SettingsSection` alias in `common/SectionCard` (no users
    left in WCR-8 files).

#### WCR-9 — Tasks list, board, activity, metrics, timeline

- **Owns:** `src/components/{tasks,board,activity,metrics,timeline}/**`,
  `src/pages/project/{BoardPage,ListPage,MetricsPage,TimelinePage}/**`, `src/hooks/{useProjectTasks,useListSelection}.ts`,
  `src/lib/{board,projectTasks,taskFilters,trash,reorder,metrics,timeline,activityFeed,activity}.ts` (+ tests).
- **Scope:** TaskFilterBar (agent / milestone Selects with `''` options, Input `sm` / `inline` for search and dates,
  `Toggle variant="pill"` instead of OutlinePill); BoardFilters (`Select variant="button"`); NewTaskForm (Selects,
  `MultiSelect` for Blocked by (Q-1: `noun="task"`, placeholder e.g. "None"), `FormField`); ArchiveDoneDialog (`ConfirmDialog mutation`, drop the reset effect);
  `DeleteTaskButton` (`useConfirm`); TaskCard footer → `AgentDot` + `RelativeTime`; TaskChips / NeedsInputBadge /
  OrphanedPill / DodChip → Badge + Tip; `TrashView` and `FilteredSummary` (#20) used by Board and List; ListPage
  footer → `ShortcutsFooter` + `LIST_SHORTCUTS`, aside → `activity/ProjectActivityPanel`; ActivityTimeline →
  `RelativeTime`; metrics: AgentsCard / TimeInStatusCard on `SectionCard padding="md"`, `StatusLegend` from
  `STATUS_STYLE`, `MetricsTiles`; timeline: TimelineChart bars / markers → Tip, `TimelineLegend`; MetricsPage /
  TimelinePage range → `useSearchParamState` (#21); Kanban move error → `MutationError prefix`.
- **Acceptance:** typecheck + tests green (TaskChips, TaskListRow, AgentsCard, TaskStatusRow, LaneLabel, SessionPanel,
  lib tests); drag & drop on Board (pointer + keyboard + Alt+Arrow) and List / subtasks unchanged; Select hotkey
  suppression (section 11) verified on the Board; Board, List (filters, trash, archived), Metrics, Timeline match
  WCR-0.
- **Model:** opus.
- **As implemented (deviations / notes for later WPs):**
  - Done: TaskFilterBar (Selects, `Toggle variant="pill"` + `Tip`, `Input inline`, `Label variant="inline"`),
    BoardFilters (`variant="button"` Select, `Button`, `Card`), SearchBox on `Input size="sm" inline` (its `className`
    is now merged onto the base), NewTaskForm (`FormField`, Selects, `MultiSelect` "Blocked by (optional)" with
    `noun="task"` and placeholder "None"; the "Ctrl/Cmd-click" hint is gone with the native multi-select),
    ArchiveDoneDialog (`ConfirmDialog mutation`, props `open` / `onOpenChange`, spread `useDisclosure().dialogProps`),
    DeleteTaskButton (`useConfirm`), TaskCard / TaskListRow (`AgentDot`, `RelativeTime`, `cardVariants`, `cn`),
    TaskChips / NeedsInputBadge / OrphanedPill / DodChip / TaskStatusRow on `Badge tip`, Trash rows (`Button`,
    `RelativeTime`, `MutationError size="xs"`), new `tasks/TrashView` + `tasks/FilteredSummary` (#20) on Board and
    List, `activity/ProjectActivityPanel` (owns the activity limit), ActivityTimeline on `RelativeTime` / `Badge`,
    `metrics/MetricsTiles`, AgentsCard / TimeInStatusCard on `SectionCard padding="md"` (the legend is the `action`,
    `self-center`), `timeline/TimelineLegend`, bars / markers / lane labels on `Tip` (markers without a task link are
    `role="img"`), SessionPanel on `Card` / `Eyebrow` / `Button variant="link"`, Metrics / Timeline range on
    `useSearchParamState`, Kanban / List move errors on `MutationError prefix`, List footer on
    `ShortcutsFooter` + `LIST_SHORTCUTS` (`className="items-center gap-4"`).
  - `barTitle` is in `lib/metrics.ts`; `Win`, `ActiveSession`, `laneKey` in `lib/timeline.ts` (+ tests). `countLabel`
    sweep in `lib/{activity,metrics,timeline,trash}.ts`.
  - KanbanBoard is split: `KanbanBoard/useBoardDrag.ts` (sensors, live drag order, drop, `dndProps` for
    `DndContext`), `KanbanBoard/useKeyboardMove.ts` (Alt+Arrow moves, focus follow, live-region text, `boardRef`),
    `KanbanBoard/dnd.ts` (`containerOf`, `collisionDetection`, `boardAccessibility`, `SubmitMove`; + `dnd.test.ts`).
  - New `tasks/FilterSelect` (not in the target tree): a Select whose trigger is as wide as its widest option (every
    label sits invisibly in one grid cell), like the native select it replaces, with a 19px line (35px tall). Without
    it the Board tab bar shifted (the native agent menu was 240px wide; a content-sized trigger jumps with the
    selection). The static markup of its trigger therefore contains every option label (`aria-hidden`, invisible).
  - `components/tasks/filterBar.ts` `FILTER_INPUT_LEADING` (`leading-[calc(1.25/0.875)]`): **`Input size="sm"`
    drops the base `text-sm` line height** (tailwind-merge removes `text-sm`, and `text-[13px]` sets no line height),
    so 13px inputs became 0.37px shorter (18.2px instead of 18.57px). The search and date inputs add the class to
    stay 1:1. **WCR-11:** add it to the `sm` size of `inputVariants` and drop the local class.
  - The date inputs listed `px-2 py-1.5`, which never applied (the base `px-2.5 py-2` comes later in the CSS); they
    keep the base padding.
  - Accepted differences: the List footer key spacing is 4px instead of 6px between the first key and `/` (common
    `ShortcutsFooter`), the Board agent trigger is 1.2px wider (chevron vs native arrow), "Blocked by" is the
    MultiSelect trigger (Q-1) instead of a 5-row list.
  - Still importing `lib/ui`: `selectedRing` (TaskCard) and `selectedInset` (TaskListRow + test). They are also
    used by ProjectCard and QuestionListRow. **WCR-11:** give them a home outside `lib/ui.ts`.
  - Checks: computed styles of every filter control match the reference; screenshots of board / list / metrics /
    timeline (light + dark, captured at the same time from this branch and from 4917bb7) differ only in the agent
    select chevron, the List footer gap and live times. Interaction checks ran against a scratch server with a temp
    DB, never the live board: the Board agent Select open + `j` keeps the selection and the listbox (section 11), Esc
    closes the listbox and keeps the selection; Alt+Arrow moves (focus stays), keyboard drag (Space / arrows / Space,
    Esc cancels), pointer drag to Done, Archive done (AlertDialog), pills, milestone Select, Clear filters; New task
    with milestone + Blocked by; List pointer reorder. No console errors. Web tests 463 -> 484.

#### WCR-10 — Shell, projects, overview, agents, notes

- **Owns:** `src/components/{shell,projects,overview,agents,notes}/**`,
  `src/pages/{ProjectsPage,OverviewPage,AgentsPage}/**`, `src/pages/project/NotesPage/**`,
  `src/hooks/{useNotifications,useTheme,useLiveUpdates}.ts`,
  `src/lib/{nav,projects,overview,agents,notes,notify,theme,auth,sound}.ts` (+ tests).
- **Scope:** AppShell → `MobileNavSheet` on Sheet (drops the Escape effect and overlay button); MobileTopBar /
  NotificationSettings → `ui/Icon`; Sidebar / SettingsNav-like items → `navItemVariants`, `Brand` folder, Badge, Tip;
  ProjectTabs → `tabsTriggerVariants({ variant: 'underline' })` (links, D-6); ProjectLayout New task → Dialog +
  `useDisclosure`, back link → `Button asChild`; ThemeToggle / NotificationSettings / ShortcutHelp → Button `icon` +
  Tip, Dialog, `Keycap size="md"`; AuthGate → Card, FormField, Input, Button; ProjectsPage → `PageHeader`,
  `NewProjectForm` folder, `useSearchParamState('new')`, `ShortcutsFooter` + `PROJECTS_SHORTCUTS`; ProjectCard → Badge,
  Tip; Overview → `PageHeader`, `useScrollToHash`, OverviewTaskRow (AgentDot, `Button asChild variant="ghostPurple"`,
  `inboxQuestionHref`); Agents → `PageHeader`, delete `currentTasks` (#23), `sortAgentRows` / `staleLast` →
  `lib/agents.ts`, OrphanedBanner `RelativeTime`; Notes → `ProjectNotesPanel` (`Toggle variant="button"` for Raw
  Markdown, `editorKeyDown`, `NotesConflictAlert`, `isConflict`), MessagesPanel (`Select` for To, Textarea,
  `Label strong`, `editorKeyDown save="enter"`), MessageItem `RelativeTime`, NotesPage `SectionCard`.
- **Acceptance:** typecheck + tests green (Sidebar, ProjectTabs, ProjectCard, NewProjectCard, overview, AgentsPage,
  MessageItem, lib tests); mobile sheet opens / closes (button, Esc, navigation); Projects, Overview, Agents, Notes,
  sidebar (desktop + mobile) match WCR-0.
- **Model:** sonnet.
- **As implemented (deviations / notes for WCR-11):**
  - New: `shell/MobileNavSheet` (Sidebar in a left `Sheet`; Radix owns Esc / overlay, the AppShell Escape effect and
    overlay button are gone; `onOpenAutoFocus` focuses the sheet because Radix would focus the theme button and its
    tooltip then swallowed the first Esc), `notes/NotesConflictAlert`. `staleLast`, `sortAgentRows` moved to
    `lib/agents.ts` (+ tests); Agents page uses `currentTaskByAgent` from `lib/overview` (local `currentTasks` deleted).
  - Migrated: Sidebar (`navItemVariants`, Badge/Tip, `navItemClass` deleted), MobileTopBar / NotificationSettings
    (`Icon`, Dialog, Button), ProjectTabs (`tabsListVariants` / `tabsTriggerVariants` underline, links), ThemeToggle,
    ShortcutHelp (Dialog, `Keycap size="md"`), ProjectLayout (Dialog + `useDisclosure`, `Button asChild`),
    ProjectHeader, AuthGate form (Card, FormField, Input, Button), ProjectsPage (`PageHeader`, `useSearchParamState('new')`,
    `ShortcutsFooter shortcuts={PROJECTS_SHORTCUTS}`), NewProjectForm, ProjectCard (Badge, Tip, `cardVariants`; dead
    `py-0.5` dropped), Overview (`PageHeader`, `useScrollToHash`, `Button asChild`), Agents (`PageHeader align="end"`,
    `useSearchParamState('state')`, OrphanedBanner `RelativeTime` / `MutationError`), notes (`Toggle variant="button"`,
    `editorKeyDown`, `isConflict`, `MutationError`, `Label strong`, `Select`, `Textarea`, MessageItem `RelativeTime`).
    The dead `lib/ui` overrides listed under WCR-5 for ProjectNotesPanel were dropped (the Raw Markdown toggle keeps
    `py-[7px]` so it stays 1:1).
  - Not done: NotesPage keeps its own Messages card markup instead of `SectionCard` (the `intro` line sits 12px under
    the heading, the original 2px); `OverviewTaskRow` / `AgentMeta` still print `shortAgo` text, not `RelativeTime`
    (the tests assert `name · 4m`); `Dot` / `LiveDot` `title` aliases are no longer used in these domains.
  - Visual check (views projects, projects-new-modal, shortcut-help, overview, agents, notes, not-found, light + dark):
    only live-data differences, plus the accepted Select chevron in the Notes "To" field. Mobile sheet checked at
    390px: opens by button, closes on Esc, on navigation and on the overlay.

#### WCR-11 — Cleanup, docs, visual check, PR

- **Owns:** everything (runs alone).
- **Scope:** delete shims (`ui/Modal`, `ui/Chip`, `ui/OutlinePill`, `ConfirmDialog onCancel`, `SettingsSection` alias,
  `isDialogOpen` alias, `'dialog[open]'` selector) and `src/lib/ui.ts`; fix stragglers the compiler reports; add
  `src/noLegacy.test.ts` (10.4); grep for unused exports in `src/lib` and `src/components` and remove them;
  `countLabel` sweep; bundle size vs WCR-2 (R-13); full visual comparison with WCR-0 (all views, light + dark,
  desktop + mobile width) and fixes; merge `main` into the branch; docs: `CLAUDE.md` Layout line for `web`
  (shadcn/ui, folder per component, `@/`), `docs/plans/README.md` index row for this plan, Status line of this spec;
  open the PR to `main` (CLAUDE.md attribution rules) and merge after green tests (user memory: merge PRs myself).
- **Acceptance:** typecheck + tests green on the branch and after merging `main`; guard tests pass; no visual
  differences other than the accepted ones (tooltip look, select chevron, R-10 if accepted), listed in the PR body.
- **Model:** sonnet (escalate to opus for visual fixes if the comparison shows drift).
- **As implemented (deviations / notes):**
  - Deleted: `ui/Modal`, `ui/Chip`, `ui/OutlinePill` (+ their shim tests; the cases live in `ui/Badge` / `ui/Toggle`),
    `ConfirmDialog onCancel`, the `SettingsSection` alias (+ its test case), the `title` aliases of `Dot`, `LiveDot`,
    `StatusStackBar`, `Breadcrumb`, `DragHandle`, `SegmentedOption.title` (now `tip`), `isDialogOpen`, the
    `'dialog[open]'` overlay selector, `tasks/FilterSelect`, `tasks/filterBar.ts`, `task/NoteHistory/SmallButton`.
  - `src/lib/ui.ts` is gone: `eyebrow` → `ui/Eyebrow` (`Eyebrow` / `eyebrowClass`), `card` → `cardVariants()`,
    `selectedRing` → `cardVariants({ selected })`, `selectedInset` → `selectedRowClass` (`ui/Card`), `mutedText` /
    `divided` inlined. The reference strings the primitive tests compare against (1:1 looks) moved to the test-only
    `src/test/referenceClasses.ts`.
  - Primitive fixes collected from WCR-6 … WCR-10: `Input size="sm"` keeps text-sm's line-height ratio (the local
    `FILTER_INPUT_LEADING` / QuickAddForm patches are gone; the date inputs are `size="sm"` + `py-2`); `Select` is as
    wide as its widest option by default (`fit="widest"`, the former FilterSelect grid, text left-aligned; `fit="content"`
    and the `link` variant hug the selected label) with the native 19px line at 13px; `Tip` opens on focus only right
    after a focus-moving key (Tab, arrows, Home / End), so a Dialog / Sheet that focuses a `Tip` trigger no longer opens
    its tooltip (and the first Esc closes the dialog); `Button variant="subtle"` has disabled styles; `RelativeTime`
    renders no empty `class`; the trash banner time is a `RelativeTime` (`lib/trash` `DELETED_BANNER_NOTE`);
    `ShortcutsFooter shortcuts` is required. Kept on purpose: `task/linkLeading.ts` (`XS_LEADING`, the 13px link
    actions that were `btnLink text-xs`) and the subtask status Select's `text-xs leading-normal` (native line height).
  - Removed test-only dead helpers: `agentsLine`, `statusShares`, `legacyRedirect`, `statusClasses` (its cases now
    assert `BADGE_TONE_CLASSES[STATUS_STYLE[s].badge]`), `NEXT_STATUS`; `countLabel` sweep (QuestionsBanner,
    `lib/github`, `lib/settings`, `lib/webhooks`).
  - Bundle (R-13): the routes were already lazy (WCR-3); the 566 kB entry was vendor code (react-dom, zod, router,
    query, Radix). `vite.config.ts` splits `react`, `query` and `zod` vendor chunks; Radix, dnd-kit and the Markdown
    stack stay with Rollup so lazy-only parts stay in the page chunks. Before: entry 566.4 kB / 177.9 kB gzip (Vite
    > 500 kB warning). After (with main merged): entry 175.8 / 58.3 + react 262.0 / 83.3 + zod 93.9 / 26.6 + query
    39.8 / 11.7 = 179.9 kB gzip on first load, no chunk over 500 kB. WCR-2 baseline was 476.96 / 145.78 kB gzip, so the
    shadcn / Radix layer plus main's pagination code cost ~34 kB gzip (budget 60 kB).
  - `main` (7c86a73: web pagination, Markdown handoffs) merged into the branch and ported: `api/queries/{tasks,
    activity,milestones}.ts`, `common/LoadMore`, the KanbanBoard hooks (`safeDrop`, `'load-more'`), Board / List on the
    paged feed, `activity/EarlierActivity` (task page `ActivityCard`, `ProjectActivityPanel`), MilestonesPanel pager
    (`EntityListSection footer`) and `milestones/MilestoneTasks`.
  - `src/noLegacy.test.ts` (10.4): no `lib/ui` / shim / old barrel import, no `../` import in components and pages,
    `index.ts` in every component and page folder, no component file directly in `components/`, `components/<domain>/`
    or `pages/`, no native `<select>`, `window.confirm`, `<dialog>` or DOM `title=`.
  - Visual check (`~/.awm/refactor-screens/report.md`): same-time captures of `origin/main` (`ref-main/`) and this
    branch (`after/`), 23 views × light / dark, plus 10 views at 390px and the question UI on a scratch server (temp DB,
    `q-ref/` / `q-after/`). Differences: live data, the accepted Select chevron (+ ~3px smaller text inset, triggers
    within ~3px of the native width), the New project Name focus ring (autoFocus kept, R-11), the List footer key gap
    (WCR-9) and the Dismiss confirmation (AlertDialog instead of `window.confirm`, Q-2). The Board agent trigger had
    centered text since WCR-9 (button `text-align`); fixed here (`text-left` in the sizing grid).

### 13.4 Compact list

| id | title | depends on | model | scope |
|---|---|---|---|---|
| WCR-2 | Foundation | — | opus | alias, deps, components.json, `cn`, lib consolidation (status, tones, format, hrefs, errors, editorKeys, activity, overlay), useHotkeys/clipboard fix |
| WCR-3 | Restructure | WCR-2 | sonnet | folder per component, renames, `@/` imports, test splits, dead code; no content change |
| WCR-4 | Queries split | WCR-2 | sonnet | `api/queries.ts` → `api/queries/*` + barrel |
| WCR-5 | Primitives & shared | WCR-3 | opus | shadcn ui/, common/, shared hooks, renderStatic, TooltipProvider, shims, guard test |
| WCR-6 | Task detail | WCR-4, WCR-5 | opus | `components/task`, TaskPage, taskEdit/noteHistory/links libs |
| WCR-7 | Inbox + questions | WCR-4, WCR-5 | sonnet | `inbox`, `questions`, InboxPage, useQuestionActions |
| WCR-8 | Settings | WCR-4, WCR-5 | opus | `settings`, `milestones`, `github`, Settings/Milestones pages, generic entity list/form adoption |
| WCR-9 | Tasks/board/metrics/timeline | WCR-4, WCR-5 | opus | `tasks`, `board`, `activity`, `metrics`, `timeline`, Board/List/Metrics/Timeline pages |
| WCR-10 | Shell/projects/overview/agents/notes | WCR-4, WCR-5 | sonnet | those domains + Projects/Overview/Agents/Notes pages, Sheet |
| WCR-11 | Cleanup + PR | WCR-6 … WCR-10 | sonnet | delete shims and lib/ui, legacy guard test, docs, visual check, PR to main |

---

## 14. Open questions for the user

- **Q-1** (D-10) **Answered 2026-10-08: Popover with checkboxes (`ui/MultiSelect`, built in WCR-5).** Original question:
  "Blocked by" in the New task form is a native multi-select today; shadcn Select has no multiple mode.
  Proposed: an always-visible scrollable checkbox list of the same size (`ui/CheckboxList`). Alternative: a
  Select-looking trigger ("2 selected") opening a Popover with checkboxes (one more Radix primitive, more clicks).
- **Q-2** (D-11) **Answered 2026-10-08: AlertDialog accepted.** Original question: with AlertDialog, confirmations no
  longer close on a click outside (Esc and Cancel still do). Accept,
  or keep ConfirmDialog on the plain Dialog primitive (closes on outside click, `role="dialog"` instead of
  `alertdialog`)?

---

## 15. Final summary (WCR-11)

- **Done:** every WP of section 13 landed on `refactor/web-components` (WCR-2 ff85052, WCR-3 3ea2957, WCR-4 649a2c2,
  WCR-5 4917bb7, WCR-7 a07f5b2, WCR-10 4cad281, WCR-8 b531f1f, WCR-6 6a30d0a, WCR-9 3e8131b, WCR-11 998625b + the merge
  of `main` 2e9f6b6). The web package now runs on shadcn/ui primitives restyled with the AWM tokens (D-1), with one
  folder per component, `@/` imports, the `api/queries/*` split, the consolidated `lib/` modules and no `lib/ui.ts`.
- **User decisions applied:** Q-1 Blocked by = `ui/MultiSelect` (Popover + checkboxes); Q-2 confirmations =
  AlertDialog (`common/ConfirmDialog`, no close on outside click); tests stay static markup (`test/renderStatic`).
- **Tests:** web 362 (WCR-2 start) → 586 after WCR-11 and the merge of `main` (server 787, plugin 114); guard tests
  `ui/noShadcnTokens.test.ts` and `src/noLegacy.test.ts`.
- **Accepted visual differences:** Select chevron and ~3px text inset (Radix trigger instead of the native select),
  the New project Name focus ring (R-11), the List footer key spacing (common `ShortcutsFooter`), the webhook load
  error as a red line instead of the EmptyState box (WCR-8), the "Blocked by" MultiSelect trigger (Q-1) and the
  AlertDialog confirmations (Q-2). Tooltips are Radix bubbles instead of native `title` tooltips.
- **Follow-ups (not done):** NotesPage Messages card not on `SectionCard` (intro gap); `OverviewTaskRow` / `AgentMeta`
  print `shortAgo` text instead of `RelativeTime` (tests assert `name · 4m`); `XS_LEADING` could become a Button
  `link` size; the List footer could take the Projects key spacing back via a `ShortcutsFooter` prop.

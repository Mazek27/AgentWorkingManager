# Web UI conventions

Spec: `docs/plans/web-components-refactor.md`.

- Primitives are shadcn/ui sources in `src/components/ui/<Name>/` (Button, Input, Select, Dialog, AlertDialog, Sheet, Tip, Badge, Card, Tabs, Toggle, ...), restyled with the AWM utilities; no shadcn CSS-variable layer and no shadcn token classes (`bg-muted`, `text-foreground`, ...; guard test `ui/noShadcnTokens.test.ts`). Shared app components live in `src/components/common/` (ConfirmDialog, MutationError, RelativeTime, SectionCard, EntityListSection, ...), shared hooks in `src/hooks/`, pure helpers in domain folders of `src/lib/` (`tasks/`, `links/`, `nav/`, `common/`, ...; imported as `@/lib/<folder>/<module>`, no loose files besides `utils.ts`).
- One folder per component: `<domain>/<Name>/<Name>.tsx` + `index.ts` (+ `<Name>.test.tsx`, private files used only there); pages too (`src/pages/<Name>/`).
- Imports use the `@/` alias (`./x` inside a folder, never `../`, no `.js` suffix in web). No class-string module (the old `lib/ui.ts` is gone): use the primitives or their `*Variants()` and `cn()`.
- No native `<select>` (ui/Select), `window.confirm` (common/ConfirmDialog / `useConfirm`), `<dialog>` (ui/Dialog) or DOM `title=` tooltips (`Tip`, plus `aria-label` for icon-only / non-interactive triggers); relative times through `RelativeTime`, mutation errors through `MutationError`.
- Tests stay node-only `renderToStaticMarkup` (no jsdom / testing-library): render through `src/test/renderStatic` (QueryClient, router, TooltipProvider) and assert on triggers, `data-tip`, `aria-*` (Radix portals are never in static markup). `src/noLegacy.test.ts` guards the rules above.

## Badges: five families

- Every chip goes through `ui/Badge` (or a family wrapper built on it); no hand-written chip classes. "Shape says the kind, colour says the state." Design: https://claude.ai/artifact/CbNJMerhQvGRdtmnb7Ywh9 (`project/System.dc.html`).
- **Alert**: tint + `semantic` + `icon` (`components/common/BadgeIcons`: QuestionIcon needs input, WarningIcon overdue, DashedCircleIcon orphaned, PauseIcon agent idle).
- **State**: tint + `semantic` + `dot` (`DotTone`; `dotPulse` pulses the dot only = live worker run; `dotPending` = CI-pending ring on PR chips). Gate and review results are State, not Data: GateChip and ReviewVerdictChip both put the result in the tone + dot (ok green, failed / open findings red, stale / uncommitted amber, skipped neutral) and sit in the State slot of TaskChips.
- **Priority**: `shape="square"` (mono 11px 600, 4px radius). P0 `tone="red" solid`, P1 `tone="amber"`, P3 `tone="neutral" ring` with muted text, P2 no chip (only `PriorityBadge showNormal`, the swimlane header, draws it as a muted ring).
- **Data**: `mono ring`. Neutral = transparent + `line-input` ring (estimate, `#id`, DoD, acceptance criteria `2/3`); `tone="amber" ring` = over plan or due soon (DueChip). Model chips via `common/ModelChip` (model tone + ring + ModelMeter, weight 500). Measurements (effort) use `bare` (+ ClockIcon), no box.
- **Meta**: plain tint, weight 400, no ring (labels, milestone with FlagIcon, parent `↑`, epic, `+N`). Quietest. Every `+N` overflow chip (LabelChips, FieldChips, UserProjects, TaskChips) is Meta: `tone="neutral"`, no `ring` / `mono` / `semantic`, no extra text colour, even though it is a count (Data is for ids and measured values).
- Chip row order on card, list and subtask row: Alert, Priority, State, Data, Meta. Meta falls off first.
- Tokens: model tones `--awm-{fable,opus,sonnet,haiku}-{chip,text,ring}`, `--awm-amber-ring`. Ring classes come from `BADGE_RING_CLASSES`, solid fills from `BADGE_SOLID_CLASSES` (`lib/common/tones.ts`). Need a new variant? Add it to Badge minimally rather than styling a chip by hand. `modelTier()` in `lib/tasks/models.ts` maps a full model id to fable/opus/sonnet/haiku.

# Web UI conventions

Spec: `docs/plans/web-components-refactor.md`.

- Primitives are shadcn/ui sources in `src/components/ui/<Name>/` (Button, Input, Select, Dialog, AlertDialog, Sheet, Tip, Badge, Card, Tabs, Toggle, ...), restyled with the AWM utilities; no shadcn CSS-variable layer and no shadcn token classes (`bg-muted`, `text-foreground`, ...; guard test `ui/noShadcnTokens.test.ts`). Shared app components live in `src/components/common/` (ConfirmDialog, MutationError, RelativeTime, SectionCard, EntityListSection, ...), shared hooks in `src/hooks/`, pure helpers in domain folders of `src/lib/` (`tasks/`, `links/`, `nav/`, `common/`, ...; imported as `@/lib/<folder>/<module>`, no loose files besides `utils.ts`).
- One folder per component: `<domain>/<Name>/<Name>.tsx` + `index.ts` (+ `<Name>.test.tsx`, private files used only there); pages too (`src/pages/<Name>/`).
- Imports use the `@/` alias (`./x` inside a folder, never `../`, no `.js` suffix in web). No class-string module (the old `lib/ui.ts` is gone): use the primitives or their `*Variants()` and `cn()`.
- No native `<select>` (ui/Select), `window.confirm` (common/ConfirmDialog / `useConfirm`), `<dialog>` (ui/Dialog) or DOM `title=` tooltips (`Tip`, plus `aria-label` for icon-only / non-interactive triggers); relative times through `RelativeTime`, mutation errors through `MutationError`.
- Tests stay node-only `renderToStaticMarkup` (no jsdom / testing-library): render through `src/test/renderStatic` (QueryClient, router, TooltipProvider) and assert on triggers, `data-tip`, `aria-*` (Radix portals are never in static markup). `src/noLegacy.test.ts` guards the rules above.

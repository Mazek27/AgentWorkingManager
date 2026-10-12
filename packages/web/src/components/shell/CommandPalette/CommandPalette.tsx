import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router';
import { useProjects, useSearch } from '@/api/queries';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useDisclosure, type Disclosure } from '@/hooks/useDisclosure';
import { useHotkeys } from '@/hooks/useHotkeys';
import { MutationError } from '@/components/common/MutationError';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Input } from '@/components/ui/Input';
import { Tip } from '@/components/ui/Tooltip';
import { Keycap } from '@/components/ui/Keycap';
import { itemHref, itemTask, matchProjects, moveCursor, paletteGroups, type PaletteItem } from '@/lib/search';
import { optionId, PaletteResults } from './PaletteResults';
import { TaskActionsView, type PaletteTask, type TaskActionsHandle } from './TaskActionsView';

/** Delay between typing and the search request. */
const SEARCH_DEBOUNCE_MS = 150;

/** Keys that move the cursor; `j` / `k` only while the result list has the focus (in the input they type). */
const MOVES: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };
const LIST_MOVES: Record<string, number> = { ...MOVES, j: 1, k: -1 };

function PaletteBody({ onClose }: { onClose(): void }) {
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [cursor, setCursor] = useState(0);
  // The actions step for one task: its own filter text and cursor; the search text is kept for the way back.
  const [target, setTarget] = useState<PaletteTask | null>(null);
  const [actionQ, setActionQ] = useState('');
  const actionsRef = useRef<TaskActionsHandle>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const debounced = useDebouncedValue(q, SEARCH_DEBOUNCE_MS);
  const search = useSearch(debounced);
  const projects = useProjects();
  const hits = q.trim() ? (search.data?.results ?? []) : [];
  const groups = useMemo(() => paletteGroups(matchProjects(projects.data ?? [], q), hits), [projects.data, q, hits]);
  const items = groups.flatMap((g) => g.items);
  const index = Math.min(cursor, items.length - 1);
  const active: PaletteItem | undefined = items[index];

  const open = (item: PaletteItem) => {
    navigate(itemHref(item));
    onClose();
  };
  const showActions = (item: PaletteItem | undefined) => {
    const task = itemTask(item);
    if (!task) return false;
    setTarget(task);
    setActionQ('');
    setCursor(0);
    return true;
  };
  const back = () => {
    setTarget(null);
    setCursor(Math.max(items.findIndex((i) => itemTask(i)?.taskId === target?.taskId), 0));
  };

  const count = target ? (actionsRef.current?.count ?? 0) : items.length;
  const move = (delta: number) => setCursor((c) => moveCursor(Math.min(c, count - 1), count, delta));
  const enter = () => {
    if (target) actionsRef.current?.run();
    else if (active) open(active);
  };

  /** Keys shared by the input and the focused list; returns true when handled. */
  const common = (e: KeyboardEvent, moves: Record<string, number>): boolean => {
    const delta = moves[e.key];
    if (delta !== undefined) move(delta);
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !target) showActions(active);
    else if (e.key === 'Enter') enter();
    else return false;
    e.preventDefault();
    return true;
  };

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (common(e, MOVES)) return;
    const input = e.currentTarget;
    const atEnd = input.selectionStart === input.value.length;
    const atStart = input.selectionStart === 0 && input.selectionEnd === 0;
    if (e.key === 'ArrowRight' && atEnd && !target && showActions(active)) e.preventDefault();
    else if (target && (e.key === 'ArrowLeft' ? atStart : e.key === 'Backspace' && input.value === '')) {
      e.preventDefault();
      back();
    } else if (e.key === 'Tab' && !e.shiftKey && count > 0) {
      e.preventDefault();
      listRef.current?.focus();
    }
  };

  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (common(e, LIST_MOVES)) return;
    if ((e.key === 'l' || e.key === 'ArrowRight') && !target) {
      if (showActions(active)) e.preventDefault();
    } else if ((e.key === 'h' || e.key === 'ArrowLeft') && target) {
      e.preventDefault();
      back();
    } else if (e.key === 'Tab' || (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey)) {
      // Back to typing: the key lands in the input.
      if (e.key === 'Tab') e.preventDefault();
      inputRef.current?.focus();
    }
  };

  const activeKey = target ? (actionsRef.current?.activeKey ?? null) : (active?.key ?? null);

  return (
    <DialogContent
      title="Search"
      description="Search tasks, handoffs, subtasks, notes and messages across all projects"
      size="wide"
      className="mt-[10vh] mb-auto"
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        inputRef.current?.focus();
      }}
      onEscapeKeyDown={(e) => {
        // Esc in the actions step goes back to the results instead of closing.
        if (target) {
          e.preventDefault();
          back();
          inputRef.current?.focus();
        }
      }}
    >
      <Input
        ref={inputRef}
        value={target ? actionQ : q}
        onChange={(e) => {
          if (target) setActionQ(e.target.value);
          else setQ(e.target.value);
          setCursor(0);
        }}
        onKeyDown={onInputKeyDown}
        placeholder={target ? `Filter the actions for “${target.title}”…` : 'Search tasks, notes, messages… or a task id'}
        aria-label={target ? 'Filter actions' : 'Search'}
        role="combobox"
        aria-expanded
        aria-controls="palette-results"
        aria-activedescendant={activeKey ? optionId(activeKey) : undefined}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
      />
      <div
        ref={listRef}
        tabIndex={-1}
        onKeyDown={onListKeyDown}
        aria-label="Results (j / k to move)"
        className="mt-3 max-h-[min(60vh,32rem)] overflow-y-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 rounded-ctl"
      >
        {target ? (
          <TaskActionsView
            target={target}
            q={actionQ}
            cursor={cursor}
            onHover={setCursor}
            onDone={onClose}
            handleRef={actionsRef}
          />
        ) : (
          <>
            <PaletteResults groups={groups} activeKey={active?.key ?? null} onPick={open} onHover={(key) => setCursor(items.findIndex((i) => i.key === key))} />
            {!q.trim() && <p className="px-2.5 py-1 text-sm text-muted">Type to search tasks, handoffs, subtasks, notes and messages across all projects.</p>}
            {q.trim() && search.isFetching && hits.length === 0 && <p className="px-2.5 py-1 text-sm text-muted">Searching…</p>}
            {q.trim() && !search.isFetching && search.isSuccess && items.length === 0 && (
              <p className="px-2.5 py-1 text-sm text-muted">No results for “{q.trim()}”.</p>
            )}
            <MutationError error={search.error} prefix="Search failed: " className="px-2.5" />
          </>
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-divider pt-2 text-xs text-muted">
        <span>
          <Keycap>↑</Keycap> <Keycap>↓</Keycap> move
        </span>
        <span>
          <Keycap>Tab</Keycap> then <Keycap>j</Keycap> <Keycap>k</Keycap>
        </span>
        <span>
          <Keycap>Enter</Keycap> {target ? 'run' : 'open'}
        </span>
        {target ? (
          <span>
            <Keycap>Esc</Keycap> back
          </span>
        ) : (
          <span>
            <Keycap>→</Keycap> task actions
          </span>
        )}
      </div>
    </DialogContent>
  );
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange(open: boolean): void;
}

/**
 * The `Ctrl+K` / `Cmd+K` command palette (CONTRACT "Search"): one input searches every project (`GET /api/search`)
 * and matches project names; results are grouped by kind. Enter opens the hit, → (or Ctrl+Enter) opens the actions
 * of its task (status, milestone, labels, copy id). Mounted only while open, so it starts empty every time.
 */
export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  return <Dialog open={open} onOpenChange={onOpenChange}>{open && <PaletteBody onClose={() => onOpenChange(false)} />}</Dialog>;
}

/**
 * The palette's open state plus its global shortcut: `Ctrl+K` / `Cmd+K` (also while typing in a field) opens it, and
 * closes it again while it is open; it does not open over another dialog. Call once (AppShell).
 */
export function useCommandPalette(): Disclosure {
  const palette = useDisclosure();
  useHotkeys(
    {},
    {
      inDialog: ['Ctrl+k', 'Ctrl+K'],
      chords: Object.fromEntries(
        ['Ctrl+k', 'Ctrl+K'].map((chord) => [
          chord,
          (_e: globalThis.KeyboardEvent, { dialogOpen }: { dialogOpen: boolean }) => {
            if (palette.open) return palette.onClose();
            if (dialogOpen) return false;
            palette.onOpen();
          },
        ]),
      ),
    },
  );
  return palette;
}

/** The sidebar / navigation-sheet button that opens the palette. */
export function SearchButton({ onClick }: { onClick(): void }) {
  return (
    <Tip content="Search everything (Ctrl+K)">
      <Button variant="icon" onClick={onClick} aria-label="Search everything (Ctrl+K)">
        <Icon name="search" />
      </Button>
    </Tip>
  );
}

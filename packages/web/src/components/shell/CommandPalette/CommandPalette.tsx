import type { SearchKind } from '@awm/shared';
import { type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useAgents, useProjects, useSearch } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import { Input } from '@/components/ui/Input';
import { Keycap } from '@/components/ui/Keycap';
import { Tip } from '@/components/ui/Tooltip';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useSearchModePref } from '@/hooks/useSearchModePref';
import {
  itemHref,
  itemTask,
  matchAgents,
  matchProjects,
  moveCursor,
  type PaletteItem,
  paletteGroups,
  semanticFallback,
} from '@/lib/nav/search';
import { optionId, PaletteResults } from './PaletteResults';
import { SearchOptions } from './SearchOptions';
import { type PaletteTask, type TaskActionsHandle, type TaskActionsState, TaskActionsView } from './TaskActionsView';

/** Delay between typing and the search request. */
const SEARCH_DEBOUNCE_MS = 150;

/** Keys that move the cursor (in the input and in the focused result list). */
const MOVES: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };

/**
 * The palette's input row (design Shell.dc): a search icon, the field (`children`, padded `pl-8`, and `pr-12` from `sm` up)
 * and an `esc` keycap at the right (Esc closes the palette, or steps back from the task actions). Below `sm` (touch, no Esc key)
 * the keycap is hidden and the field runs to the edge, so the placeholder is not clipped under it.
 */
export function PaletteInputRow({ children }: { children: ReactNode }) {
  return (
    <div className="relative">
      <Icon
        name="search"
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
      />
      {children}
      <Keycap className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 max-sm:hidden">esc</Keycap>
    </div>
  );
}

function PaletteBody({ onClose }: { onClose(): void }) {
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [cursor, setCursor] = useState(0);
  const [mode, saveMode] = useSearchModePref();
  const [kinds, setKinds] = useState<SearchKind[]>([]);
  // The actions step for one task: its own filter text and cursor; the search text is kept for the way back.
  const [target, setTarget] = useState<PaletteTask | null>(null);
  const [actionQ, setActionQ] = useState('');
  const actionsRef = useRef<TaskActionsHandle>(null);
  const [actionsState, setActionsState] = useState<TaskActionsState>({ count: 0, activeKey: null });
  // Below `sm` the long placeholder would not fit the field: use a short one.
  const small = useMediaQuery('(max-width: 639px)');
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const debounced = useDebouncedValue(q, SEARCH_DEBOUNCE_MS);
  const search = useSearch(debounced, { mode, kinds });
  const projects = useProjects();
  const agents = useAgents();
  const hits = q.trim() ? (search.data?.results ?? []) : [];
  // Agents come from data the app already has; hits carry their own alert data.
  const groups = useMemo(
    () => paletteGroups(matchProjects(projects.data ?? [], q), hits, matchAgents(agents.data ?? [], q)),
    [projects.data, agents.data, q, hits],
  );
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
    setCursor(
      Math.max(
        items.findIndex((i) => itemTask(i)?.taskId === target?.taskId),
        0,
      ),
    );
  };

  const count = target ? actionsState.count : items.length;
  const move = (delta: number) => setCursor((c) => moveCursor(Math.min(c, count - 1), count, delta));
  const enter = () => {
    if (target) actionsRef.current?.run();
    else if (active) open(active);
  };

  /** Keys shared by the input and the focused list; returns true when handled. */
  const common = (e: KeyboardEvent, moves: Record<string, number>): boolean => {
    const delta = moves[e.key];
    if (delta !== undefined) move(delta);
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
    if (common(e, MOVES)) return;
    if (e.key === 'ArrowRight' && !target) {
      if (showActions(active)) e.preventDefault();
    } else if (e.key === 'ArrowLeft' && target) {
      e.preventDefault();
      back();
    } else if (e.key === 'Tab' || (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey)) {
      // Back to typing: the key lands in the input.
      if (e.key === 'Tab') e.preventDefault();
      inputRef.current?.focus();
    }
  };

  const activeKey = target ? actionsState.activeKey : (active?.key ?? null);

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
      <PaletteInputRow>
        <Input
          ref={inputRef}
          value={target ? actionQ : q}
          onChange={(e) => {
            if (target) setActionQ(e.target.value);
            else setQ(e.target.value);
            setCursor(0);
          }}
          onKeyDown={onInputKeyDown}
          placeholder={
            target
              ? `Filter the actions for “${target.title}”…`
              : small
                ? 'Search, or a task id…'
                : 'Search tasks, notes, messages… or a task id'
          }
          aria-label={target ? 'Filter actions' : 'Search'}
          role="combobox"
          aria-expanded
          aria-controls="palette-results"
          aria-activedescendant={activeKey ? optionId(activeKey) : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck={false}
          className="pr-2.5 pl-8 sm:pr-12"
        />
      </PaletteInputRow>
      {!target && (
        <SearchOptions
          mode={mode}
          onMode={(m) => {
            saveMode(m);
            setCursor(0);
          }}
          kinds={kinds}
          onKinds={(k) => {
            setKinds(k);
            setCursor(0);
          }}
        />
      )}
      <div
        ref={listRef}
        tabIndex={-1}
        onKeyDown={onListKeyDown}
        aria-label="Results"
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
            onState={setActionsState}
          />
        ) : (
          <>
            {/* Not on placeholder data: right after a mode switch the previous (keyword) result is still shown. */}
            {q.trim() && !search.isPlaceholderData && semanticFallback(mode, search.data) && (
              <p className="px-2.5 pb-1 text-xs text-muted">
                Semantic search is unavailable (embeddings off or the model is down); showing keyword results.
              </p>
            )}
            <PaletteResults
              groups={groups}
              activeKey={active?.key ?? null}
              onPick={open}
              onHover={(key) => setCursor(items.findIndex((i) => i.key === key))}
            />
            {!q.trim() && (
              <p className="px-2.5 py-1 text-sm text-muted">
                Type to search tasks, handoffs, subtasks, notes and messages across all projects.
              </p>
            )}
            {q.trim() && search.isFetching && hits.length === 0 && (
              <p className="px-2.5 py-1 text-sm text-muted">Searching…</p>
            )}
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
 * The command palette (CONTRACT "Search"), opened with the sidebar's search button: one input searches every
 * project (`GET /api/search`) and matches project names; results are grouped by kind. Enter opens the hit, → opens
 * the actions of its task (status, milestone, labels, copy id). Mounted only while open, so it starts empty every
 * time.
 */
export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && <PaletteBody onClose={() => onOpenChange(false)} />}
    </Dialog>
  );
}

/** The sidebar / navigation-sheet button that opens the palette. */
export function SearchButton({ onClick }: { onClick(): void }) {
  return (
    <Tip content="Search everything">
      <Button variant="icon" onClick={onClick} aria-label="Search everything">
        <Icon name="search" />
      </Button>
    </Tip>
  );
}

/**
 * Trello board JSON import (plan 3.5): a board export (`lists`, `cards`, `checklists`, `labels`; `actions` ignored)
 * into the normalised draft. Pure, no DB access. Lists become statuses (`options.listStatus`, then the status
 * synonyms; unknown lists -> todo and listed in `statusValues` with `mapsTo: null`), checklists become subtasks or acceptance criteria (`options.checklists`),
 * labels keep their name (else their colour name), `due` becomes `dueDate`, `shortUrl` the original external ref.
 */
import { type ImportOptions, type ImportResult, LABEL_COLORS, type LabelColor } from '@awm/shared';
import { InvalidInputError } from '../../errors.js';
import {
  type DraftSubtask,
  type DraftTask,
  draftSubtask,
  draftTask,
  emptyDraft,
  fail,
  type ImportDraft,
  ignoreField,
  warn,
} from './draft.js';
import { mapStatus } from './value-maps.js';

/** A parsed Trello board: the draft plus the list names with the status they map to. */
export type TrelloImportDraft = ImportDraft & {
  statusValues: NonNullable<ImportResult['statusValues']>;
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number.MAX_SAFE_INTEGER);

const COLOR_MAP: Record<string, LabelColor> = { purple: 'violet', sky: 'cyan', black: 'gray', none: 'gray' };
const baseColor = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/_(dark|light|subtle)$/, '');

/** Trello colour (`green`, `blue_dark`, `sky_light`, ...) to a label colour; null = unknown / none. */
function labelColor(raw: string): LabelColor | null {
  const base = baseColor(raw);
  if (base === '') return null;
  const mapped = COLOR_MAP[base] ?? base;
  return (LABEL_COLORS as readonly string[]).includes(mapped) ? (mapped as LabelColor) : null;
}

/** ISO datetime to the UTC `YYYY-MM-DD`; null when it is not a date. */
function dueDay(raw: string): string | null {
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().slice(0, 10);
}

/** Trello object ids start with the creation time (8 hex digits, unix seconds). */
function createdFromId(id: string): string | undefined {
  if (!/^[0-9a-f]{24}$/i.test(id)) return undefined;
  const secs = parseInt(id.slice(0, 8), 16);
  return secs > 0 ? new Date(secs * 1000).toISOString() : undefined;
}

/** `auto` mode: a checklist named like acceptance criteria (accept..., criteri..., definition of done, DoD, AC as a whole word). */
const CRITERIA_NAME = /accept|criteri|definition of done|\bdod\b|\bac\b/i;

/** Parses a Trello board export into a draft. InvalidInputError (400) for a file that is not a board export. */
export function parseTrello(content: string, options: ImportOptions): TrelloImportDraft {
  let json: unknown;
  try {
    json = JSON.parse(content.replace(/^﻿/, ''));
  } catch {
    throw new InvalidInputError('The file is not valid JSON');
  }
  if (!isObj(json) || !Array.isArray(json.cards)) {
    throw new InvalidInputError('Not a Trello board export (no "cards" array)');
  }

  const draft: TrelloImportDraft = { ...emptyDraft(), statusValues: [] };
  const checklistMode = options.checklists ?? 'auto';
  const includeClosed = options.includeClosed === true;

  // Lists in board order (`pos`, then file order).
  const lists = arr(json.lists)
    .filter(isObj)
    .map((l, i) => ({
      id: str(l.id),
      name: str(l.name).trim() || '(unnamed list)',
      closed: l.closed === true,
      pos: num(l.pos),
      i,
    }))
    .sort((a, b) => a.pos - b.pos || a.i - b.i);
  const listIndex = new Map(lists.map((l, i) => [l.id, i]));
  const listOf = new Map(lists.map((l) => [l.id, l]));

  const boardLabels = new Map<string, { name: string; color: string }>();
  for (const l of arr(json.labels).filter(isObj))
    boardLabels.set(str(l.id), { name: str(l.name).trim(), color: str(l.color) });

  const checklists = new Map<string, Obj>();
  const checklistsOfCard = new Map<string, Obj[]>();
  for (const c of arr(json.checklists).filter(isObj)) {
    checklists.set(str(c.id), c);
    const list = checklistsOfCard.get(str(c.idCard)) ?? [];
    list.push(c);
    checklistsOfCard.set(str(c.idCard), list);
  }

  const labelSeen = new Map<string, number>(); // lower-case name -> index in draft.labels
  const noteLabel = (name: string, color: LabelColor | null) => {
    const key = name.toLowerCase();
    const at = labelSeen.get(key);
    if (at === undefined) {
      labelSeen.set(key, draft.labels.length);
      draft.labels.push(color ? { name, color } : { name });
    } else if (color && !draft.labels[at]!.color) {
      draft.labels[at]!.color = color;
    }
  };

  const statusCounts = new Map<string, { count: number; mapsTo: ReturnType<typeof mapStatus> }>();
  const statusOfList = (name: string) => {
    let entry = statusCounts.get(name);
    if (!entry) {
      entry = { count: 0, mapsTo: mapStatus(name, options.listStatus) };
      statusCounts.set(name, entry);
    }
    return entry;
  };
  for (const l of lists) if (includeClosed || !l.closed) statusOfList(l.name);

  const rawCards = json.cards as unknown[];
  draft.rows = rawCards.length;
  const cards: { c: Obj; row: number }[] = [];
  rawCards.forEach((c, i) => {
    if (isObj(c)) cards.push({ c, row: i + 1 });
    else {
      draft.skipped++;
      warn(draft, 'Card is not an object, skipped', i + 1);
    }
  });
  cards.sort((a, b) => {
    const la = listIndex.get(str(a.c.idList)) ?? Number.MAX_SAFE_INTEGER;
    const lb = listIndex.get(str(b.c.idList)) ?? Number.MAX_SAFE_INTEGER;
    return la - lb || num(a.c.pos) - num(b.c.pos) || a.row - b.row;
  });

  const seenRefs = new Set<string>();
  for (const { c, row } of cards) {
    const list = listOf.get(str(c.idList));
    const title = str(c.name).trim();
    const archived = c.closed === true || list?.closed === true;
    if (archived && !includeClosed) {
      draft.skipped++;
      warn(draft, `Closed ${c.closed === true ? 'card' : 'list'} skipped${title ? `: ${title}` : ''}`, row);
      continue;
    }
    const entry = statusOfList(list?.name ?? '(no list)');
    entry.count++;

    let ref: string | null = str(c.id) || null;
    if (ref !== null) {
      if (seenRefs.has(ref)) {
        warn(draft, `Duplicate card id ${ref}, ref dropped`, row);
        ref = null;
      } else seenRefs.add(ref);
    }

    // Labels: the card's own, else the board's by id; name, else the colour name.
    const rawLabels = arr(c.labels)
      .filter(isObj)
      .map((l) => ({ name: str(l.name).trim(), color: str(l.color) }));
    if (rawLabels.length === 0) {
      for (const id of arr(c.idLabels)) {
        const l = boardLabels.get(str(id));
        if (l) rawLabels.push(l);
      }
    }
    const labels: string[] = [];
    for (const l of rawLabels) {
      const name = l.name || baseColor(l.color);
      if (name === '') continue;
      if (!labels.some((x) => x.toLowerCase() === name.toLowerCase())) labels.push(name);
      noteLabel(name, labelColor(l.color));
    }

    // Checklists in the card's order, then any that only point at the card.
    const ordered: Obj[] = [];
    for (const id of arr(c.idChecklists)) {
      const cl = checklists.get(str(id));
      if (cl && !ordered.includes(cl)) ordered.push(cl);
    }
    for (const cl of checklistsOfCard.get(str(c.id)) ?? []) if (!ordered.includes(cl)) ordered.push(cl);
    const itemsOf = (cl: Obj) =>
      arr(cl.checkItems)
        .filter(isObj)
        .filter((it) => str(it.name).trim() !== '')
        .sort((a, b) => num(a.pos) - num(b.pos));
    const withItems = ordered.filter((cl) => itemsOf(cl).length > 0);
    const asCriteria = (cl: Obj) =>
      checklistMode === 'criteria' || (checklistMode === 'auto' && CRITERIA_NAME.test(str(cl.name)));
    const criteria: DraftTask['criteria'] = [];
    for (const cl of withItems.filter(asCriteria)) {
      for (const it of itemsOf(cl)) criteria.push({ text: str(it.name).trim(), done: it.state === 'complete' });
    }
    const subtaskLists = withItems.filter((cl) => !asCriteria(cl));
    const subtasks: DraftSubtask[] = [];
    for (const cl of subtaskLists) {
      const prefix = subtaskLists.length > 1 ? `${str(cl.name).trim() || 'Checklist'}: ` : '';
      for (const it of itemsOf(cl)) {
        subtasks.push(
          draftSubtask(prefix + str(it.name).trim(), { status: it.state === 'complete' ? 'done' : 'todo' }),
        );
      }
    }

    let dueDate: string | null = null;
    const due = str(c.due);
    if (due !== '') {
      dueDate = dueDay(due);
      if (dueDate === null) warn(draft, `Invalid due date "${due}", ignored`, row);
    }

    const original: DraftTask['original'] = {};
    const createdAt = createdFromId(str(c.id));
    if (createdAt) original.createdAt = createdAt;
    const url = str(c.shortUrl) || str(c.url);
    if (url) original.externalRef = url;

    if (arr(c.idMembers).length > 0) ignoreField(draft, 'members');
    if (arr(c.attachments).length > 0) ignoreField(draft, 'attachments');

    draft.tasks.push(
      draftTask(row, title, {
        ref,
        description: str(c.desc).trim() === '' ? null : str(c.desc),
        status: entry.mapsTo ?? 'todo',
        archived,
        labels,
        subtasks,
        criteria,
        dueDate,
        original,
      }),
    );
  }

  if (draft.tasks.length === 0 && draft.skipped === 0) fail(draft, 'The board has no cards');
  draft.statusValues = [...statusCounts].map(([value, e]) => ({ value, count: e.count, mapsTo: e.mapsTo }));
  return draft;
}

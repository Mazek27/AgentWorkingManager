/**
 * Geometry of the agent flow map on its canvas (`/agents?view=tree`): the view transform (zoom and pan), the level of
 * detail, hit testing and text fitting. Pure; `drawFlow` and `FlowCanvas` own the canvas and the pointer.
 *
 * A point of the map is drawn on screen at `(x * k + view.x, y * k + view.y)`.
 */

export interface FlowView {
  k: number;
  x: number;
  y: number;
}

export interface FlowSize {
  width: number;
  height: number;
}

export interface FlowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const FLOW_ZOOM_MIN = 0.2;
export const FLOW_ZOOM_MAX = 1.6;
/** From here up a node shows its description and a bubble its summary. */
export const FLOW_ZOOM_DETAIL = 0.7;
/** Below this a node is only a tinted block with a short name. */
export const FLOW_ZOOM_COMPACT = 0.42;
/** Factor of one zoom button or key press. */
export const FLOW_ZOOM_STEP = 1.25;
/** Free space above a node: its tool bubbles stand there. */
export const FLOW_BUBBLE_LANE = 34;

export type FlowLevel = 'detail' | 'compact' | 'overview';

export function flowLevel(k: number): FlowLevel {
  if (k >= FLOW_ZOOM_DETAIL) return 'detail';
  return k >= FLOW_ZOOM_COMPACT ? 'compact' : 'overview';
}

export const clampZoom = (k: number): number => Math.max(FLOW_ZOOM_MIN, Math.min(FLOW_ZOOM_MAX, k));

/** The view scaled by `factor` so that the map point under `(px, py)` stays there; the zoom limits apply. */
export function zoomAt(view: FlowView, px: number, py: number, factor: number): FlowView {
  const k = clampZoom(view.k * factor);
  const scale = k / view.k;
  return { k, x: px - (px - view.x) * scale, y: py - (py - view.y) * scale };
}

/** Wheel notches to a zoom factor. A pinch arrives as a wheel event with `ctrlKey` and small deltas. */
export function wheelFactor(deltaY: number, pinch: boolean): number {
  return Math.exp(-deltaY * (pinch ? 0.01 : 0.0015));
}

/** Smallest box around `rects`, with room for the bubbles above the top row; null without rects. */
export function flowBounds(rects: readonly FlowRect[]): FlowRect | null {
  if (rects.length === 0) return null;
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y - FLOW_BUBBLE_LANE));
  const right = Math.max(...rects.map((r) => r.x + r.width));
  const bottom = Math.max(...rects.map((r) => r.y + r.height));
  return { x, y, width: right - x, height: bottom - y };
}

/** The view that shows all of `bounds` centred in `size`, at no more than 100%. */
export function fitView(bounds: FlowRect, size: FlowSize, pad = 32): FlowView {
  const k = clampZoom(
    Math.min(
      1,
      (size.width - pad * 2) / Math.max(1, bounds.width),
      (size.height - pad * 2) / Math.max(1, bounds.height),
    ),
  );
  return {
    k,
    x: (size.width - bounds.width * k) / 2 - bounds.x * k,
    y: (size.height - bounds.height * k) / 2 - bounds.y * k,
  };
}

/**
 * The view moved as little as possible so `rect` is on screen, clear of `rightInset` px on the right (the docked
 * preview). Returns `view` itself when it already is.
 */
export function panIntoView(view: FlowView, rect: FlowRect, size: FlowSize, rightInset = 0, pad = 24): FlowView {
  const left = rect.x * view.k + view.x;
  const right = (rect.x + rect.width) * view.k + view.x;
  const top = (rect.y - FLOW_BUBBLE_LANE) * view.k + view.y;
  const bottom = (rect.y + rect.height) * view.k + view.y;
  const maxRight = size.width - rightInset - pad;
  const maxBottom = size.height - pad;
  let dx = 0;
  if (left < pad) dx = pad - left;
  else if (right > maxRight) dx = Math.max(maxRight - right, pad - left);
  let dy = 0;
  if (top < pad) dy = pad - top;
  else if (bottom > maxBottom) dy = Math.max(maxBottom - bottom, pad - top);
  return dx === 0 && dy === 0 ? view : { k: view.k, x: view.x + dx, y: view.y + dy };
}

const anyInView = (rects: readonly FlowRect[], view: FlowView, size: FlowSize): boolean =>
  rects.some(
    (r) =>
      (r.x + r.width) * view.k + view.x > 0 &&
      r.x * view.k + view.x < size.width &&
      (r.y + r.height) * view.k + view.y > 0 &&
      r.y * view.k + view.y < size.height,
  );

/**
 * The fitted view when a scene change took every node out of sight (nodes were on screen with `before`, none is with
 * `after`), else null. A view the user panned off the map stays where it is.
 */
export function refitView(
  before: readonly FlowRect[],
  after: readonly FlowRect[],
  view: FlowView,
  size: FlowSize,
): FlowView | null {
  const bounds = flowBounds(after);
  if (!bounds || !anyInView(before, view, size) || anyInView(after, view, size)) return null;
  return fitView(bounds, size);
}

/** A node as hit testing sees it. */
export interface FlowHitNode extends FlowRect {
  id: string;
  kind: 'agent' | 'project';
  foldable: boolean;
}

export type FlowHit = { kind: 'fold' | 'agent' | 'project'; id: string };

/** Radius of a fold knob in map units: at least 12, and at least 12 px on screen. */
export const knobRadius = (k: number): number => Math.max(12, 12 / k);

/** What is under the screen point `(px, py)`: a fold knob wins over the node it sits on. */
export function hitTest(nodes: Iterable<FlowHitNode>, view: FlowView, px: number, py: number): FlowHit | null {
  const x = (px - view.x) / view.k;
  const y = (py - view.y) / view.k;
  const r = knobRadius(view.k);
  let inside: FlowHit | null = null;
  for (const n of nodes) {
    if (n.foldable) {
      const dx = x - (n.x + n.width);
      const dy = y - (n.y + n.height / 2);
      if (dx * dx + dy * dy <= r * r) return { kind: 'fold', id: n.id };
    }
    if (x >= n.x && x <= n.x + n.width && y >= n.y && y <= n.y + n.height) inside = { kind: n.kind, id: n.id };
  }
  return inside;
}

export type MeasureText = (text: string) => number;

/** `text` cut with an ellipsis to fit `maxWidth`. */
export function ellipsize(text: string, maxWidth: number, measure: MeasureText): string {
  if (measure(text) <= maxWidth) return text;
  let cut = text;
  while (cut.length > 1 && measure(`${cut.trimEnd()}…`) > maxWidth) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

/** `text` wrapped on spaces into at most `maxLines` lines; the last one ends in an ellipsis when text is left over. */
export function wrapLines(text: string, maxWidth: number, maxLines: number, measure: MeasureText): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  let used = 0;
  for (const word of words) {
    const next = line === '' ? word : `${line} ${word}`;
    if (line !== '' && measure(next) > maxWidth) {
      lines.push(line);
      if (lines.length === maxLines) break;
      line = word;
    } else {
      line = next;
    }
    used += 1;
  }
  if (lines.length === maxLines) {
    const rest = words.slice(used).join(' ');
    const last = lines[maxLines - 1] as string;
    lines[maxLines - 1] = ellipsize(rest === '' ? last : `${last} ${rest}`, maxWidth, measure);
    return lines;
  }
  if (line !== '') lines.push(ellipsize(line, maxWidth, measure));
  return lines;
}

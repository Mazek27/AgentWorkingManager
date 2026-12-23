import { type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu';
import { Icon } from '@/components/ui/Icon/Icon';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { flowBubbleGone } from '@/lib/agents/flowBubbles';
import {
  FLOW_BUBBLE_LANE,
  FLOW_ZOOM_COMPACT,
  FLOW_ZOOM_STEP,
  type FlowHit,
  type FlowLevel,
  type FlowView,
  fitView,
  flowBounds,
  flowLevel,
  hitTest,
  panIntoView,
  refitView,
  wheelFactor,
  zoomAt,
} from '@/lib/agents/flowCanvas';
import { FLOW_FADE_MS } from '@/lib/agents/flowGhosts';
import {
  drawFlow,
  type FlowNodePosition,
  type FlowPalette,
  type FlowScene,
  NODE_IN_MS,
  readFlowPalette,
} from './drawFlow';

const LANDING_PAD = 24;
const DRAG_THRESHOLD = 4;
/** Time constant of the view and node easing, in ms. */
const VIEW_EASE_MS = 90;
const NODE_EASE_MS = 110;
const KEY_PAN = 80;
/** Width of the docked preview plus its margin: an opened node is kept clear of it. */
export const FLOW_PANEL_INSET = 396;

const LEVEL_LABEL: Record<FlowLevel, string> = { detail: 'Detail', compact: 'Compact', overview: 'Overview' };
/** The zoom the level menu jumps to: inside the level's range (detail from 0.7, compact from 0.42). */
const LEVEL_ZOOM: Record<FlowLevel, number> = { detail: 1, compact: (FLOW_ZOOM_COMPACT + 0.7) / 2, overview: 0.3 };

const settled = (a: FlowView, b: FlowView) =>
  Math.abs(a.k - b.k) < 0.0005 && Math.abs(a.x - b.x) < 0.1 && Math.abs(a.y - b.y) < 0.1;

export interface FlowCanvasProps {
  scene: FlowScene;
  openId: string | null;
  /** The node the keyboard is on (its control in the agent list has the focus). */
  focusId: string | null;
  onHit: (hit: FlowHit) => void;
  /** A click on the empty canvas. */
  onBackground?: () => void;
  /** Laid over the canvas in map coordinates, moving and scaling with it: the signal dots. */
  overlay?: ReactNode;
}

/**
 * The canvas of the flow map with its zoom controls. React renders it once per scene; the view, the node positions and
 * the hover state live in refs and a `requestAnimationFrame` loop draws from them, so panning and zooming re-render
 * nothing but the zoom readout. The loop draws only while something changes or moves.
 */
export function FlowCanvas({ scene, openId, focusId, onHit, onBackground, overlay }: FlowCanvasProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const [percent, setPercent] = useState(100);

  const view = useRef<FlowView | null>(null);
  const goal = useRef<FlowView | null>(null);
  const positions = useRef(new Map<string, FlowNodePosition>());
  const sceneRef = useRef(scene);
  const palette = useRef<FlowPalette | null>(null);
  const hover = useRef<string | null>(null);
  const drag = useRef<{ x: number; y: number; viewX: number; viewY: number; moved: boolean } | null>(null);
  const dirty = useRef(true);
  const bubblingBefore = useRef(false);
  const live = useRef({ openId, focusId, reduced });
  live.current = { openId, focusId, reduced };

  const size = useCallback(() => {
    const rect = canvas.current?.getBoundingClientRect();
    return { width: rect?.width ?? 0, height: rect?.height ?? 0 };
  }, []);

  const setGoal = useCallback((next: FlowView) => {
    goal.current = next;
    dirty.current = true;
  }, []);

  const zoomCentre = useCallback(
    (factor: number) => {
      if (!goal.current) return;
      const s = size();
      setGoal(zoomAt(goal.current, s.width / 2, s.height / 2, factor));
    },
    [setGoal, size],
  );

  const fit = useCallback(() => {
    const bounds = flowBounds(sceneRef.current.nodes);
    if (bounds) setGoal(fitView(bounds, size()));
  }, [setGoal, size]);

  useEffect(() => {
    const next = goal.current && refitView(sceneRef.current.nodes, scene.nodes, goal.current, size());
    sceneRef.current = scene;
    dirty.current = true;
    if (next) setGoal(next);
  }, [scene, setGoal, size]);

  // Keep the open and the keyboard's node on screen, clear of the docked preview.
  useEffect(() => {
    const id = focusId ?? openId;
    const node = id === null ? undefined : sceneRef.current.nodes.find((n) => n.id === id);
    dirty.current = true;
    if (!node || !goal.current) return;
    const next = panIntoView(goal.current, node, size(), openId === null ? 0 : FLOW_PANEL_INSET);
    if (next !== goal.current) setGoal(next);
  }, [focusId, openId, setGoal, size]);

  // The theme: a class on <html>.
  useEffect(() => {
    const root = document.documentElement;
    const read = () => {
      palette.current = readFlowPalette(root);
      dirty.current = true;
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  // The web fonts arrive after the first draw.
  useEffect(() => {
    let active = true;
    document.fonts?.ready.then(() => {
      if (active) dirty.current = true;
    });
    return () => {
      active = false;
    };
  }, []);

  // A wheel listener React would attach as passive, and the page must not scroll under the map.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!goal.current) return;
      const rect = el.getBoundingClientRect();
      setGoal(zoomAt(goal.current, e.clientX - rect.left, e.clientY - rect.top, wheelFactor(e.deltaY, e.ctrlKey)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [setGoal]);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const resize = new ResizeObserver(() => {
      dirty.current = true;
    });
    resize.observe(el);
    let raf = 0;
    let last = 0;
    const frame = (time: number) => {
      raf = requestAnimationFrame(frame);
      const dt = last === 0 ? 0 : Math.min(100, time - last);
      last = time;
      const c = el.getContext('2d');
      const p = palette.current;
      const box = el.getBoundingClientRect();
      if (!c || !p || box.width === 0 || box.height === 0) return;
      const current = sceneRef.current;
      const { reduced: still, openId: open, focusId: focus } = live.current;

      if (!view.current || !goal.current) {
        const landing: FlowView = {
          k: 1,
          x: LANDING_PAD,
          y: LANDING_PAD + FLOW_BUBBLE_LANE,
        };
        const first = open === null ? undefined : current.nodes.find((n) => n.id === open);
        const start = first ? panIntoView(landing, first, box, FLOW_PANEL_INSET) : landing;
        view.current = { ...start };
        goal.current = { ...start };
      }

      const moved = new Set<string>();
      const pos = positions.current;
      let moving = false;
      const nodeMix = still ? 1 : 1 - Math.exp(-dt / NODE_EASE_MS);
      const firstFrame = pos.size === 0;
      for (const n of current.nodes) {
        moved.add(n.id);
        const at = pos.get(n.id);
        if (!at) {
          // The first view is simply there; a node that appears later grows out of its parent.
          const parent = firstFrame || n.parentId === null ? undefined : pos.get(n.parentId);
          pos.set(n.id, {
            x: parent && !still ? parent.x : n.x,
            y: parent && !still ? parent.y : n.y,
            bornAt: firstFrame ? 0 : time,
          });
          dirty.current = true;
          continue;
        }
        const dx = n.x - at.x;
        const dy = n.y - at.y;
        if (Math.abs(dx) > 0.1 || Math.abs(dy) > 0.1) {
          at.x += dx * nodeMix;
          at.y += dy * nodeMix;
          moving = true;
        } else {
          at.x = n.x;
          at.y = n.y;
        }
        if (at.bornAt !== 0 && time - at.bornAt < NODE_IN_MS) moving = true;
        at.leftAt = n.leaving ? (at.leftAt ?? time) : undefined;
        if (at.leftAt !== undefined && time - at.leftAt < FLOW_FADE_MS) moving = true;
      }
      for (const id of pos.keys()) if (!moved.has(id)) pos.delete(id);

      const v = view.current;
      const g = goal.current;
      if (!settled(v, g)) {
        const mix = still ? 1 : 1 - Math.exp(-dt / VIEW_EASE_MS);
        v.k += (g.k - v.k) * mix;
        v.x += (g.x - v.x) * mix;
        v.y += (g.y - v.y) * mix;
        moving = true;
      } else if (v.k !== g.k || v.x !== g.x || v.y !== g.y) {
        v.k = g.k;
        v.x = g.x;
        v.y = g.y;
        moving = true;
      }
      const waiting = !still && current.nodes.some((n) => n.state === 'waiting');
      // Dots cycle and bubbles fade by the clock alone, with no new data. Reduced motion still ends them on time.
      const wallNow = Date.now();
      const bubbling = [...current.bubbles.values()].some((list) => list.some((b) => !flowBubbleGone(b, wallNow)));
      const justEnded = bubblingBefore.current && !bubbling;
      bubblingBefore.current = bubbling;
      if (!moving && !waiting && !bubbling && !justEnded && !dirty.current) return;
      dirty.current = false;

      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(box.width * dpr);
      const h = Math.round(box.height * dpr);
      if (el.width !== w || el.height !== h) {
        el.width = w;
        el.height = h;
      }
      drawFlow(c, {
        scene: current,
        positions: pos,
        view: v,
        palette: p,
        width: box.width,
        height: box.height,
        dpr,
        now: time,
        wallNow,
        reduced: still,
        hoverId: hover.current,
        openId: open,
        focusId: focus,
      });
      if (overlayRef.current) {
        overlayRef.current.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.k}) translate(-16px, -16px)`;
      }
      setPercent(Math.round(g.k * 100));
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      resize.disconnect();
    };
  }, []);

  const hitAt = (e: PointerEvent<HTMLCanvasElement>): FlowHit | null => {
    const el = canvas.current;
    if (!el || !view.current) return null;
    const rect = el.getBoundingClientRect();
    const nodes = sceneRef.current.nodes
      .filter((n) => !n.leaving)
      .map((n) => {
        const at = positions.current.get(n.id);
        return { ...n, x: at?.x ?? n.x, y: at?.y ?? n.y };
      });
    return hitTest(nodes, view.current, e.clientX - rect.left, e.clientY - rect.top);
  };

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || !goal.current) return;
    drag.current = { x: e.clientX, y: e.clientY, viewX: goal.current.x, viewY: goal.current.y, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    const el = e.currentTarget;
    if (d) {
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (Math.abs(dx) + Math.abs(dy) > DRAG_THRESHOLD) d.moved = true;
      if (d.moved && goal.current && view.current) {
        goal.current = { k: goal.current.k, x: d.viewX + dx, y: d.viewY + dy };
        view.current.x = goal.current.x;
        view.current.y = goal.current.y;
        dirty.current = true;
        el.style.cursor = 'grabbing';
      }
      return;
    }
    const hit = hitAt(e);
    const id = hit && hit.kind !== 'fold' ? hit.id : null;
    if (id !== hover.current) {
      hover.current = id;
      dirty.current = true;
    }
    el.style.cursor = hit ? 'pointer' : 'grab';
  };

  const onPointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    drag.current = null;
    e.currentTarget.style.cursor = 'grab';
    if (!d || d.moved) return;
    const hit = hitAt(e);
    if (hit) onHit(hit);
    else onBackground?.();
  };

  const onPointerLeave = () => {
    if (hover.current !== null) {
      hover.current = null;
      dirty.current = true;
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const g = goal.current;
    if (!g) return;
    const pan = (x: number, y: number) => setGoal({ k: g.k, x: g.x + x, y: g.y + y });
    const actions: Record<string, () => void> = {
      '+': () => zoomCentre(FLOW_ZOOM_STEP),
      '=': () => zoomCentre(FLOW_ZOOM_STEP),
      '-': () => zoomCentre(1 / FLOW_ZOOM_STEP),
      '0': fit,
      ArrowLeft: () => pan(KEY_PAN, 0),
      ArrowRight: () => pan(-KEY_PAN, 0),
      ArrowUp: () => pan(0, KEY_PAN),
      ArrowDown: () => pan(0, -KEY_PAN),
    };
    const action = actions[e.key];
    if (!action) return;
    e.preventDefault();
    action();
  };

  return (
    <>
      <canvas
        ref={canvas}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the map takes its zoom and pan keys here; the agents are in the list after it.
        tabIndex={0}
        role="application"
        aria-label="Agent map. Plus and minus zoom, zero fits the map, the arrow keys move it. The agents are listed after it."
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onPointerLeave={onPointerLeave}
        onKeyDown={onKeyDown}
        className="absolute inset-0 block size-full cursor-grab touch-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      />
      <div
        ref={overlayRef}
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 origin-top-left"
        data-testid="flow-overlay"
      >
        {overlay}
      </div>
      <div
        role="group"
        aria-label="Zoom"
        className="absolute bottom-3 left-3 z-20 flex items-center overflow-hidden rounded-board border border-line bg-surface"
      >
        <Button
          variant="icon"
          aria-label="Zoom out"
          className="size-9 rounded-none text-base"
          onClick={() => zoomCentre(1 / FLOW_ZOOM_STEP)}
        >
          −
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label="Zoom level"
            className="flex h-9 min-w-[128px] items-center justify-center gap-1 text-xs text-fg-body outline-none hover:bg-bg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          >
            <span aria-live="polite">
              <span className="font-mono font-semibold" data-testid="flow-zoom">
                {percent}%
              </span>{' '}
              {LEVEL_LABEL[flowLevel(percent / 100)]}
            </span>
            <Icon name="chevron-down" className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="top" className="min-w-[140px]">
            {(Object.keys(LEVEL_LABEL) as FlowLevel[]).map((level) => (
              <DropdownMenuItem
                key={level}
                onSelect={() => {
                  if (goal.current) zoomCentre(LEVEL_ZOOM[level] / goal.current.k);
                }}
              >
                {LEVEL_LABEL[level]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          variant="icon"
          aria-label="Zoom in"
          className="size-9 rounded-none text-base"
          onClick={() => zoomCentre(FLOW_ZOOM_STEP)}
        >
          +
        </Button>
        <Button variant="ghost" className="h-9 rounded-none border-l border-line px-3" onClick={fit}>
          <svg
            viewBox="0 0 24 24"
            className="size-4"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            aria-hidden="true"
          >
            <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
          </svg>
          <span>Fit</span>
        </Button>
        <Button
          variant="ghost"
          className="h-9 rounded-none border-l border-line px-3"
          onClick={() => {
            if (goal.current) zoomCentre(1 / goal.current.k);
          }}
        >
          100%
        </Button>
      </div>
    </>
  );
}

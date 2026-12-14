import {
  type FlowBubble,
  flowBubbleGone,
  flowBubbleLook,
  layoutBubbles,
  runningBubbles,
} from '@/lib/agents/flowBubbles';
import { ellipsize, FLOW_ZOOM_DETAIL, type FlowLevel, flowLevel, knobRadius, wrapLines } from '@/lib/agents/flowCanvas';

export type FlowNodeState = 'live' | 'waiting' | 'idle' | 'stale';

/** Everything the canvas draws of one node; the map builds it from the rows on each render. */
export interface FlowSceneNode {
  id: string;
  kind: 'agent' | 'project';
  parentId: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  name: string;
  /** Agent nodes: the state with its label; a project has neither. */
  state?: FlowNodeState;
  stateLabel?: string;
  role?: string | null;
  /** `$0.42`; an agent's own cost. */
  cost?: string;
  /** What the agent does; drawn in italics when `textIsFallback`. Projects: `3 agents · $1.20`. */
  text: string | null;
  textIsFallback?: boolean;
  /** Projects: `2 live`. */
  liveLabel?: string;
  chips: readonly { kind: 'waiting' | 'stale'; label: string }[];
  foldable: boolean;
  folded: boolean;
  /** Shown on the knob of a folded node. */
  foldedCount?: number;
  /** Stale or removed: dimmed. */
  dimmed: boolean;
  /** A tool call just failed: a red border for the flash. */
  failing: boolean;
}

export interface FlowSceneLink {
  id: string;
  parentId: string;
  childId: string;
  dashed: boolean;
}

export interface FlowScene {
  nodes: readonly FlowSceneNode[];
  links: readonly FlowSceneLink[];
  /** Tool-call bubbles per agent. */
  bubbles: ReadonlyMap<string, readonly FlowBubble[]>;
}

/** Colours and fonts from the theme's custom properties; read again when the theme changes. */
export interface FlowPalette {
  canvas: string;
  surface: string;
  line: string;
  input: string;
  chip: string;
  fg: string;
  body: string;
  muted: string;
  accent: string;
  accentBg: string;
  purple: string;
  purpleText: string;
  purpleChip: string;
  amber: string;
  amberText: string;
  green: string;
  greenDeep: string;
  red: string;
  redText: string;
  redBg: string;
  redBorder: string;
  sans: string;
  mono: string;
}

export function readFlowPalette(el: Element): FlowPalette {
  const css = getComputedStyle(el);
  const v = (name: string) => css.getPropertyValue(`--awm-${name}`).trim();
  return {
    canvas: v('col-bg'),
    surface: v('surface'),
    line: v('border'),
    input: v('border-input'),
    chip: v('chip'),
    fg: v('fg'),
    body: v('fg-body'),
    muted: v('fg-muted'),
    accent: v('accent'),
    accentBg: v('accent-bg'),
    purple: v('purple'),
    purpleText: v('purple-text'),
    purpleChip: v('purple-chip'),
    amber: v('amber'),
    amberText: v('amber-text'),
    green: v('green'),
    greenDeep: v('green-deep'),
    red: v('red'),
    redText: v('red-text'),
    redBg: v('red-bg'),
    redBorder: v('red-border'),
    sans: css.getPropertyValue('--font-sans').trim() || 'system-ui, sans-serif',
    mono: css.getPropertyValue('--font-mono').trim() || 'monospace',
  };
}

const RADIUS = 10;
/** A node fades in over this long when it first appears. */
export const NODE_IN_MS = 300;
const WAIT_RING_MS = 2000;
const STALE_ALPHA = 0.72;

/** A node's current spot: nodes ease towards their layout position. */
export interface FlowNodePosition {
  x: number;
  y: number;
  /** Clock time it first appeared; 0 = was there from the start. */
  bornAt: number;
}

export interface DrawInput {
  scene: FlowScene;
  positions: ReadonlyMap<string, FlowNodePosition>;
  view: { k: number; x: number; y: number };
  palette: FlowPalette;
  width: number;
  height: number;
  dpr: number;
  now: number;
  /** Epoch ms, for the bubbles: `now` is the animation clock. */
  wallNow: number;
  reduced: boolean;
  hoverId: string | null;
  openId: string | null;
  focusId: string | null;
}

function dotColor(p: FlowPalette, s: FlowNodeState | undefined): string {
  if (s === 'waiting') return p.purple;
  if (s === 'idle') return p.amber;
  if (s === 'stale') return p.red;
  return p.green;
}

function stateTextColor(p: FlowPalette, s: FlowNodeState | undefined): string {
  if (s === 'waiting') return p.purpleText;
  if (s === 'idle') return p.amberText;
  if (s === 'stale') return p.redText;
  return p.greenDeep;
}

function fillText(c: CanvasRenderingContext2D, text: string, x: number, y: number, font: string, color: string) {
  c.font = font;
  c.fillStyle = color;
  c.fillText(text, x, y);
}

function fitText(
  c: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  font: string,
  color: string,
  maxWidth: number,
) {
  c.font = font;
  c.fillStyle = color;
  c.fillText(
    ellipsize(text, maxWidth, (s) => c.measureText(s).width),
    x,
    y,
  );
}

function box(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
}

function drawLink(
  c: CanvasRenderingContext2D,
  input: DrawInput,
  link: FlowSceneLink,
  byId: Map<string, FlowSceneNode>,
) {
  const parent = byId.get(link.parentId);
  const child = byId.get(link.childId);
  const a = input.positions.get(link.parentId);
  const b = input.positions.get(link.childId);
  if (!parent || !child || !a || !b) return;
  const x1 = a.x + parent.width;
  const y1 = a.y + parent.height / 2;
  const x2 = b.x;
  const y2 = b.y + child.height / 2;
  const mid = (x1 + x2) / 2;
  c.globalAlpha = child.dimmed ? STALE_ALPHA : 1;
  c.strokeStyle = input.palette.input;
  c.lineWidth = 1.5 / Math.max(input.view.k, 0.6);
  c.setLineDash(link.dashed ? [5, 4] : []);
  c.beginPath();
  c.moveTo(x1, y1);
  c.bezierCurveTo(mid, y1, mid, y2, x2, y2);
  c.stroke();
  c.setLineDash([]);
  c.globalAlpha = 1;
}

function drawKnob(c: CanvasRenderingContext2D, input: DrawInput, n: FlowSceneNode, x: number, y: number) {
  const { palette: p, view } = input;
  const r = knobRadius(view.k);
  c.fillStyle = p.surface;
  c.strokeStyle = p.line;
  c.lineWidth = 1 / view.k;
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fill();
  c.stroke();
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  fillText(
    c,
    n.folded && n.foldedCount !== undefined ? String(n.foldedCount) : n.folded ? '›' : '‹',
    x,
    y + 0.5,
    `600 ${11 / Math.min(view.k, 1)}px ${p.sans}`,
    p.body,
  );
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
}

function drawChips(c: CanvasRenderingContext2D, input: DrawInput, n: FlowSceneNode, right: number, y: number) {
  const { palette: p } = input;
  let x = right;
  const font = `600 11px ${p.sans}`;
  c.font = font;
  for (const chip of [...n.chips].reverse()) {
    const w = c.measureText(chip.label).width + 12;
    x -= w;
    c.fillStyle = chip.kind === 'waiting' ? p.purpleChip : p.redBg;
    box(c, x, y, w, 17, 4);
    c.fill();
    fillText(c, chip.label, x + 6, y + 12.5, font, chip.kind === 'waiting' ? p.purpleText : p.redText);
    x -= 4;
  }
}

function drawProject(c: CanvasRenderingContext2D, input: DrawInput, n: FlowSceneNode, x: number, y: number) {
  const { palette: p, view } = input;
  const level = flowLevel(view.k);
  if (level === 'detail') {
    fitText(c, n.name, x + 14, y + 26, `700 14px ${p.sans}`, p.fg, n.width - 34);
    if (n.text) fitText(c, n.text, x + 14, y + 47, `400 12px ${p.sans}`, p.body, n.width - 34);
    if (n.liveLabel) fillText(c, n.liveLabel, x + 14, y + 68, `600 12px ${p.sans}`, p.greenDeep);
    drawChips(c, input, n, x + n.width - 20, y + 56);
  } else {
    const size = 13 / view.k;
    fitText(
      c,
      n.name,
      x + 12,
      y + n.height / 2 + size * 0.36,
      `700 ${size}px ${p.sans}`,
      p.fg,
      n.width - 16 - knobRadius(view.k),
    );
  }
}

function drawAgentDetail(c: CanvasRenderingContext2D, input: DrawInput, n: FlowSceneNode, x: number, y: number) {
  const { palette: p, view } = input;
  const rightPad = n.foldable ? 22 : 14;
  c.fillStyle = dotColor(p, n.state);
  c.beginPath();
  c.arc(x + 18, y + 21, 4, 0, Math.PI * 2);
  c.fill();
  let costWidth = 0;
  if (n.cost) {
    const font = `400 11px ${p.mono}`;
    c.font = font;
    costWidth = c.measureText(n.cost).width;
    fillText(c, n.cost, x + n.width - rightPad - costWidth, y + 25, font, p.muted);
  }
  fitText(c, n.name, x + 30, y + 26, `600 14px ${p.sans}`, p.fg, n.width - 30 - rightPad - costWidth - 8);
  const stateFont = `600 12px ${p.sans}`;
  fillText(c, n.stateLabel ?? '', x + 12, y + 46, stateFont, stateTextColor(p, n.state));
  c.font = stateFont;
  let after = x + 12 + c.measureText(n.stateLabel ?? '').width + 8;
  if (n.role) {
    const roleFont = `400 11px ${p.sans}`;
    c.font = roleFont;
    const w = c.measureText(n.role).width + 12;
    c.fillStyle = p.chip;
    box(c, after, y + 34, w, 17, 4);
    c.fill();
    fillText(c, n.role, after + 6, y + 46, roleFont, p.body);
    after += w + 8;
  }
  drawChips(c, input, n, x + n.width - rightPad, y + 34);
  if (!n.text) return;
  // The description fades in over the first steps of the level, so crossing it does not pop.
  c.save();
  c.globalAlpha *= 0.35 + 0.65 * Math.min(1, (view.k - FLOW_ZOOM_DETAIL) / 0.08);
  c.font = `${n.textIsFallback ? 'italic ' : ''}400 12.5px ${p.sans}`;
  c.fillStyle = n.textIsFallback ? p.muted : p.body;
  const lines = wrapLines(n.text, n.width - 12 - rightPad, 3, (s) => c.measureText(s).width);
  lines.forEach((line, i) => {
    c.fillText(line, x + 12, y + 68 + i * 16);
  });
  c.restore();
}

function drawAgentCompact(c: CanvasRenderingContext2D, input: DrawInput, n: FlowSceneNode, x: number, y: number) {
  const { palette: p, view } = input;
  const size = 13 / view.k;
  const rightPad = n.foldable ? 22 / view.k : 12;
  const dot = 5 / view.k;
  c.fillStyle = dotColor(p, n.state);
  c.beginPath();
  c.arc(x + 12 + dot, y + n.height * 0.34, dot, 0, Math.PI * 2);
  c.fill();
  const nameX = x + 12 + dot * 2 + 6 / view.k;
  fitText(
    c,
    n.name,
    nameX,
    y + n.height * 0.34 + size * 0.36,
    `600 ${size}px ${p.sans}`,
    p.fg,
    x + n.width - rightPad - nameX,
  );
  const label =
    n.chips.length > 0 ? `${n.stateLabel} · ${n.chips.map((m) => m.label).join(', ')}` : (n.stateLabel ?? '');
  fitText(
    c,
    label,
    x + 12,
    y + n.height * 0.78,
    `600 ${11 / view.k}px ${p.sans}`,
    stateTextColor(p, n.state),
    n.width - 12 - rightPad,
  );
}

function drawAgentOverview(c: CanvasRenderingContext2D, input: DrawInput, n: FlowSceneNode, x: number, y: number) {
  const { palette: p, view } = input;
  const color = dotColor(p, n.state);
  c.save();
  c.globalAlpha *= 0.16;
  c.fillStyle = color;
  box(c, x, y, n.width, n.height, RADIUS);
  c.fill();
  c.restore();
  const dot = Math.max(6, 6 / view.k);
  c.fillStyle = color;
  c.beginPath();
  c.arc(x + 12 + dot, y + n.height / 2, dot, 0, Math.PI * 2);
  c.fill();
  const size = 12 / view.k;
  const nameX = x + 12 + dot * 2 + 6 / view.k;
  fitText(
    c,
    n.name.replace(/^claude-code-/, ''),
    nameX,
    y + n.height / 2 + size * 0.36,
    `600 ${size}px ${p.sans}`,
    p.fg,
    x + n.width - (n.foldable ? 22 / view.k : 12) - nameX,
  );
}

function drawNode(c: CanvasRenderingContext2D, input: DrawInput, n: FlowSceneNode, level: FlowLevel) {
  const { palette: p, view, now, reduced } = input;
  const pos = input.positions.get(n.id);
  if (!pos) return;
  const { x, y } = pos;
  const grow = reduced || pos.bornAt === 0 ? 1 : Math.min(1, (now - pos.bornAt) / NODE_IN_MS);
  c.save();
  c.globalAlpha = (n.dimmed ? STALE_ALPHA : 1) * (1 - (1 - grow) ** 3);
  c.fillStyle = p.surface;
  box(c, x, y, n.width, n.height, RADIUS);
  c.fill();
  const hovered = input.hoverId === n.id;
  c.strokeStyle = n.failing ? p.red : hovered ? p.input : p.line;
  c.lineWidth = (n.failing || hovered ? 1.5 : 1) / view.k;
  c.stroke();
  if (n.state === 'waiting') {
    const phase = reduced ? 0 : (now % WAIT_RING_MS) / WAIT_RING_MS;
    c.save();
    c.strokeStyle = p.purple;
    c.lineWidth = 2 / view.k;
    if (!reduced) c.globalAlpha *= 0.8 * (1 - phase);
    box(c, x - phase * 6, y - phase * 6, n.width + phase * 12, n.height + phase * 12, RADIUS + phase * 4);
    c.stroke();
    c.restore();
  }
  if (n.kind === 'project') drawProject(c, input, n, x, y);
  else if (level === 'detail') drawAgentDetail(c, input, n, x, y);
  else if (level === 'compact') drawAgentCompact(c, input, n, x, y);
  else drawAgentOverview(c, input, n, x, y);
  c.restore();
  if (n.foldable) drawKnob(c, input, n, x + n.width, y + n.height / 2);
  if (input.openId === n.id || input.focusId === n.id) {
    const gap = 3 / view.k;
    c.strokeStyle = p.accent;
    c.lineWidth = 2 / view.k;
    box(c, x - gap, y - gap, n.width + gap * 2, n.height + gap * 2, RADIUS + gap);
    c.stroke();
  }
}

/** Longest summary on a bubble, in characters. */
const BUBBLE_SUMMARY_MAX = 18;
/** Width of the dots slot in characters, with its space: the bubble keeps its width while they cycle. */
const DOTS_SLOT = ' ...';

function bubbleSummary(b: FlowBubble): string {
  return b.summary.length > BUBBLE_SUMMARY_MAX ? `${b.summary.slice(0, BUBBLE_SUMMARY_MAX - 1)}…` : b.summary;
}

function drawResultMark(
  c: CanvasRenderingContext2D,
  phase: 'ok' | 'error',
  x: number,
  y: number,
  unit: number,
  p: FlowPalette,
) {
  c.save();
  c.strokeStyle = phase === 'ok' ? p.green : p.red;
  c.lineWidth = 1.6 * unit;
  c.lineCap = 'round';
  c.lineJoin = 'round';
  c.beginPath();
  if (phase === 'ok') {
    c.moveTo(x - 4 * unit, y);
    c.lineTo(x - unit, y + 3 * unit);
    c.lineTo(x + 4 * unit, y - 3 * unit);
  } else {
    c.moveTo(x - 3 * unit, y - 3 * unit);
    c.lineTo(x + 3 * unit, y + 3 * unit);
    c.moveTo(x + 3 * unit, y - 3 * unit);
    c.lineTo(x - 3 * unit, y + 3 * unit);
  }
  c.stroke();
  c.restore();
}

/** The bubbles above one node. Detail: tool and summary. Compact: the tool only, at a constant size on screen. */
function drawBubbles(
  c: CanvasRenderingContext2D,
  input: DrawInput,
  n: FlowSceneNode,
  bubbles: readonly FlowBubble[],
  level: FlowLevel,
) {
  const { palette: p, view, wallNow, reduced } = input;
  const pos = input.positions.get(n.id);
  if (!pos) return;
  const live = bubbles.filter((b) => !flowBubbleGone(b, wallNow));
  if (live.length === 0) return;
  const unit = level === 'detail' ? 1 : 1 / view.k;
  const size = 11 * unit;
  const pad = 8 * unit;
  const h = 24 * unit;
  const gap = 6 * unit;
  const y = pos.y - h - 8 * unit;
  const regular = `400 ${size}px ${p.mono}`;
  const bold = `600 ${size}px ${p.mono}`;
  const summaryOf = (b: FlowBubble) => (level === 'detail' ? bubbleSummary(b) : '');
  const parts = (b: FlowBubble) => {
    c.font = bold;
    const tool = c.measureText(b.tool).width;
    c.font = regular;
    const summary = summaryOf(b) ? c.measureText(` ${summaryOf(b)}`).width : 0;
    const slot = c.measureText(DOTS_SLOT).width;
    const elapsed = flowBubbleLook(b, wallNow, reduced).elapsed;
    const time = elapsed ? c.measureText(` ${elapsed}`).width : 0;
    return { tool, summary, slot, time, elapsed };
  };
  c.font = bold;
  const overflowWidth = c.measureText('+99').width + pad * 2;
  const row = layoutBubbles(
    live,
    (b) => {
      const w = parts(b);
      return pad * 2 + w.tool + w.summary + w.slot + w.time;
    },
    n.width,
    gap,
    overflowWidth,
  );
  for (const { bubble: b, x: dx, width } of row.shown) {
    const look = flowBubbleLook(b, wallNow, reduced);
    if (look.alpha <= 0) continue;
    const w = parts(b);
    const x = pos.x + dx;
    const top = y - look.rise * unit;
    const failed = look.phase === 'error';
    const running = look.phase === 'running';
    c.save();
    c.globalAlpha = look.alpha * (n.dimmed ? STALE_ALPHA : 1);
    c.fillStyle = failed ? p.redBg : running ? p.accentBg : p.surface;
    c.strokeStyle = failed ? p.redBorder : running ? p.accent : p.line;
    c.lineWidth = unit;
    box(c, x, top, width, h, 7 * unit);
    c.fill();
    c.stroke();
    const tailX = x + 12 * unit;
    const tailY = top + h;
    c.beginPath();
    c.moveTo(tailX, tailY - 0.5 * unit);
    c.lineTo(tailX + 5 * unit, tailY + 5 * unit);
    c.lineTo(tailX + 10 * unit, tailY - 0.5 * unit);
    c.closePath();
    c.fill();
    c.beginPath();
    c.moveTo(tailX, tailY);
    c.lineTo(tailX + 5 * unit, tailY + 5 * unit);
    c.lineTo(tailX + 10 * unit, tailY);
    c.stroke();
    const base = top + h / 2 + size * 0.36;
    let cx = x + pad;
    fillText(c, b.tool, cx, base, bold, failed ? p.redText : p.fg);
    cx += w.tool;
    if (w.summary > 0) {
      fillText(c, ` ${summaryOf(b)}`, cx, base, regular, look.phase === 'unknown' ? p.muted : p.body);
      cx += w.summary;
    }
    if (running) {
      fillText(c, ` ${look.dots}`, cx, base, bold, p.accent);
      cx += w.slot;
      if (look.elapsed) fillText(c, ` ${look.elapsed}`, cx, base, regular, p.muted);
    } else if (look.phase === 'ok' || look.phase === 'error') {
      drawResultMark(c, look.phase, cx + 9 * unit, top + h / 2, unit, p);
    }
    c.restore();
  }
  if (row.overflow > 0) {
    const label = `+${row.overflow}`;
    c.font = bold;
    const width = c.measureText(label).width + pad * 2;
    const x = pos.x + row.overflowX;
    c.fillStyle = p.chip;
    c.strokeStyle = p.line;
    c.lineWidth = unit;
    box(c, x, y, width, h, 7 * unit);
    c.fill();
    c.stroke();
    fillText(c, label, x + pad, y + h / 2 + size * 0.36, bold, p.body);
  }
}

/** Overview: a count of the running calls instead of bubbles. */
function drawBubbleCount(c: CanvasRenderingContext2D, input: DrawInput, n: FlowSceneNode, count: number) {
  const { palette: p, view } = input;
  const pos = input.positions.get(n.id);
  if (!pos || count === 0) return;
  const r = 10 / view.k;
  const x = pos.x + n.width - r / 2;
  const y = pos.y + r / 2;
  c.fillStyle = p.accent;
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fill();
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  fillText(c, String(count), x, y + 0.5 / view.k, `600 ${11 / view.k}px ${p.mono}`, p.surface);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
}

/** Draws the whole map; only what is in view. Called from the animation loop, never during a React render. */
export function drawFlow(c: CanvasRenderingContext2D, input: DrawInput): void {
  const { scene, view, palette: p, width, height, dpr, positions } = input;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.fillStyle = p.canvas;
  c.fillRect(0, 0, width, height);
  const step = 40 * view.k;
  if (step >= 14) {
    c.fillStyle = p.line;
    const ox = ((view.x % step) + step) % step;
    const oy = ((view.y % step) + step) % step;
    for (let gx = ox; gx < width; gx += step) for (let gy = oy; gy < height; gy += step) c.fillRect(gx, gy, 1.5, 1.5);
  }
  c.setTransform(dpr * view.k, 0, 0, dpr * view.k, dpr * view.x, dpr * view.y);
  const byId = new Map(scene.nodes.map((n) => [n.id, n]));
  const margin = 80 / view.k;
  const left = -view.x / view.k - margin;
  const top = -view.y / view.k - margin;
  const right = (width - view.x) / view.k + margin;
  const bottom = (height - view.y) / view.k + margin;
  const inView = (n: FlowSceneNode) => {
    const pos = positions.get(n.id);
    return pos && pos.x + n.width >= left && pos.x <= right && pos.y + n.height >= top && pos.y <= bottom;
  };
  for (const l of scene.links) {
    const a = byId.get(l.parentId);
    const b = byId.get(l.childId);
    if (a && b && (inView(a) || inView(b))) drawLink(c, input, l, byId);
  }
  const level = flowLevel(view.k);
  for (const n of scene.nodes) if (inView(n)) drawNode(c, input, n, level);
  // After every node: a bubble stands in the gap above its node and must not be covered by the one above.
  for (const n of scene.nodes) {
    const bubbles = scene.bubbles.get(n.id);
    if (!bubbles || !inView(n)) continue;
    if (level === 'overview') drawBubbleCount(c, input, n, runningBubbles(bubbles));
    else drawBubbles(c, input, n, bubbles, level);
  }
}

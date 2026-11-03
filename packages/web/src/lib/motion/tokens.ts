/** Motion tokens shared by the affectUI-style components (collapse, tickers, stopwatch). */

/** The affectUI easing: fast start, long soft landing. */
export const MOTION_EASING = 'cubic-bezier(0.22,1,0.36,1)';
/** Collapse / expand of a disclosure body. */
export const COLLAPSE_MS = 380;
/** Number ticker (odometer) roll. */
export const TICKER_MS = 900;
/** Stopwatch repaint interval while running. */
export const STOPWATCH_TICK_MS = 100;
/** The media query behind `useReducedMotion`. */
export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

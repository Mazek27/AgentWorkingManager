/**
 * Text of the 13px filter-bar inputs (search, dates): `Input size="sm"` sets only the font size, but these inputs
 * kept the 20/14 line height of the base `text-sm` before the primitives (18.57px at 13px), which makes them
 * 34.56px / 36.56px tall. Kept here so the filter rows stay 1:1.
 */
export const FILTER_INPUT_LEADING = 'leading-[calc(1.25/0.875)]';

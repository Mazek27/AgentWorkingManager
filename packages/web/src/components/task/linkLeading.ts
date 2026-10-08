/**
 * Line height of the 13px link actions in the property card ("Add dependency", "Create GitHub issue", "Unlink"):
 * they were `btnLink text-xs`, where `text-xs` lost the font size to `text-[13px]` but still set its line height
 * (`calc(1 / 0.75)`, 17.33px at 13px). Kept so the rows stay 1:1.
 */
export const XS_LEADING = 'leading-[calc(1/0.75)]';

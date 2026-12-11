// No-flash theme: apply the stored preference before the first paint.
// Keep in sync with src/lib/theme.ts (parseThemePref, resolveTheme, applyTheme, THEME_COLORS).
(() => {
  let pref = 'system';
  try {
    const raw = localStorage.getItem('awm.theme');
    if (raw === 'light' || raw === 'dark') pref = raw;
  } catch (_e) {}
  let dark = pref === 'dark';
  if (pref === 'system') {
    try {
      dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch (_e) {}
  }
  document.documentElement.classList.toggle('dark', dark);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#0F1115' : '#F6F7F9');
})();

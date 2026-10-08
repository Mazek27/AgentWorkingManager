const key = 'font-semibold text-fg';

/** Bottom of the Inbox list pane: the three shortcuts that matter here (the full sheet is behind `?`). */
export function ShortcutsFooter() {
  return (
    <div className="mt-auto flex flex-wrap gap-4 px-5 py-3.5 text-xs text-muted">
      <span>
        <strong className={key}>j / k</strong> next, previous
      </span>
      <span>
        <strong className={key}>1–9</strong> pick an option
      </span>
      <span>
        <strong className={key}>Ctrl Enter</strong> send
      </span>
    </div>
  );
}

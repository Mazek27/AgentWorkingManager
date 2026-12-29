# Plugin conventions

- Hooks, skill commands and the statusline are the native client `crates/awm-client` ("Plugin client" in `docs/INSTALL-NATIVE.md`), started by `plugin/client/awm.sh` / `awm.ps1`: change both launchers together. Put the logic there, not in scripts. Keep the client free of the server crates and of new dependencies where possible: it starts on every hook event, and it links no Apple framework. Repo settings (`.claude/awm.json`) are read in `src/settings.rs`; docs in `plugin/README.md`, record in `docs/plans/plugin-skills.md`.
- Two things stay JS on purpose, do not port or delete them: `plugin/scripts/lib/vitest-reporter.mjs` (it runs inside the tested project's vitest) and the monitor pane `plugin/hooks/monitor/`.
- The monitor pane is a hooks module: vitest covers only `lib/*.ts` via `test/monitor-*.test.mjs`; `register.test.ts` runs with `claude plugin test plugin`, plus `claude plugin validate plugin` and `tsc -p plugin`.

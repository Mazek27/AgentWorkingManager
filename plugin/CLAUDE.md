# Plugin conventions

- Plugin CLI scripts (`plugin/scripts/*.mjs`, `plugin/statusline/*.mjs`) are dependency-free, with the pure logic in `plugin/scripts/lib/` (`format.mjs` for the statusline) so tests import it. Repo settings (`.claude/awm.json`) go through `plugin/hooks/scripts/settings.mjs` (`loadSettings`, `hookEnabled`) on top of the single `readRepoSettings` in `lib.mjs`; docs in `plugin/README.md`, record in `docs/plans/plugin-skills.md`.

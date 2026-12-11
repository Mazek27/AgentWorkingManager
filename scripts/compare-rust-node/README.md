# Rust vs Node read-model comparison

Checks that the Rust read services (overview + summary, metrics in several windows, timeline, trace, agent costs,
task actual time / effort / costUsd) return the same JSON as the Node server on a real database, with a fixed clock.

Work on two throwaway copies of a backup, never on the live database (both sides open their copy read-write):

```bash
mkdir -p target/compare            # git-ignored
cp <backup>.db target/compare/node.db
cp <backup>.db target/compare/rust.db
pnpm install && pnpm --filter @awm/shared build
AWM_EMBED=off pnpm --filter @awm/server exec tsx ../../scripts/compare-rust-node/node-dump.ts \
  "$PWD/target/compare/node.db" "$PWD/target/compare/node.json"
node scripts/cargo.mjs test -p awm-core --release --test compare_node -- --ignored   # writes rust.json
node scripts/compare-rust-node/compare.mjs target/compare
rm -r target/compare               # the copies are large
```

The clock and the windows live in `node-dump.ts`; the Rust test (`crates/awm-core/tests/compare_node.rs`) reads them,
and the project and task ids, from `node.json`. `compare.mjs` compares numbers by value and lists equal numbers that
are printed differently (`3` vs `3.0`) separately.

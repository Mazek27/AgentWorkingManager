# Adding a CLI command in Rust (recipe)

Written with AWM-762 (CLI core in `crates/awm-cli`). The Node files `packages/server/src/cli.ts` and `cli/<name>.ts`
and their tests are the specification: same command names, flags, output text and exit codes (hooks and scripts parse
them).

## 1. One file per group, nothing shared

`crates/awm-cli/src/commands/mod.rs` declares every group (`init`, `export`, `backup`, `backup_prune`, `import`,
`purge`, `backfill_links`, `user`, `task`, `status`, `worker`, `migrate`); `cli.rs` names each group's `Args` in the
`Command` enum and `main.rs` calls its `run`. A command ticket edits ONLY its own `commands/<group>.rs` (plus its
tests); the stub there is replaced by the real clap `Args` (flags, subcommands, help text as in Node) and a real `run`.
Never touch `cli.rs`, `commands/mod.rs` or `main.rs` for a group; a new shared helper goes into your own file first.
`serve` and `health` live in `main.rs` (boot code the server tickets extend); `migrate` is the smallest finished example.

```rust
#[derive(clap::Args, Debug)]
#[command(about = "<the Node description>")]
pub struct Args { /// <Node help text>
    #[arg(long, value_name = "path")] pub db: Option<PathBuf> }

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    run_cli_command(ctx, body(ctx, args)).await   // Err(CliError) -> message on stderr, exit_code 1 or 2
}
```

Exit codes: a domain / HTTP error is 1, a usage error or an unreachable server is 2 for the REST-client groups
(`task`, `status`, `worker`; `cli.rs` maps clap's usage errors to 2 there and 1 elsewhere, as commander does).

## 2. What the core gives you (`client.rs`, `format.rs`, `resolve.rs`)

- `CliContext` (env snapshot, cwd, columns, `out` / `err` sinks): build your own in tests, capture the sinks.
- REST commands: `#[command(flatten)] CommonOptions` (`--url --project --token --agent`), `Api::new(ctx, &opts,
  DEFAULT_TIMEOUT)`, `api.call::<T>(ApiRequest::get(path))` (deserialises into the `awm-shared` types; errors already
  carry Node's texts and exit codes), `resolve_project`, `resolve_task` (key, full id or prefix).
- Output: `task_line`, `status_line`, `task_detail_text`, `short_id`, `truncate`, `one_line`.
- Database commands (`backup`, `export`, `import`, `purge`, `user`, ...): `open_local_db(Some(path))` opens the file
  without a server (`--db` > `AWM_DB_PATH` > `~/.awm/awm.db`); run migrations only where Node does.

## 3. Proving a command

1. Port the Node test cases of the command as Rust tests next to it. For a REST command drive a throwaway server (the
   `serve_once` helper in `client.rs` tests shows a one-shot mock; a real `awm serve` on a free port and a temp
   database works too). Never use the live board or its database.
2. Output text that Node prints from a pure function can be recorded as a golden: extend
   `crates/awm-cli/golden/record.mjs` (it imports the Node `.ts` through Node's type stripping), run it, commit the
   changed `golden/format.json`, and assert in a test as `src/golden_tests.rs` does. Never re-record to make Rust pass.
3. `node scripts/cargo.mjs test -p awm-cli`, `node scripts/cargo.mjs @lint`, `pnpm check`, `pnpm lint`.
4. Tick your lines in `rust-parity-checklist.md`.

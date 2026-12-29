# Native `awm` binary

The server and CLI are one Rust binary, `awm` (`crates/awm-cli`). The plugin hooks never run it: they run in their
own small client (see "Plugin client") and only talk to the board over HTTP. The files
below are builds of `awm` for machines without a Rust toolchain. From a checkout, build it with
`node scripts/cargo.mjs build --release -p awm-cli` (-> `target/release/awm`).

## PostgreSQL 17

The board lives in PostgreSQL 17; `awm` does not bundle it. It also runs the client tools `pg_dump` / `pg_restore`
(version 17) for backups and `awm import`: keep them on `PATH`, or name them in `AWM_PG_DUMP` / `AWM_PG_RESTORE`.

Install:

- Debian / Ubuntu (PostgreSQL's own apt repository):

  ```bash
  sudo apt install -y postgresql-common
  sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
  sudo apt install -y postgresql-17
  ```

- Windows: `winget install PostgreSQL.PostgreSQL.17` (tools in `C:\Program Files\PostgreSQL\17\bin`).
- macOS: `brew install postgresql@17 && brew services start postgresql@17`.
- Other systems: <https://www.postgresql.org/download/>. In Docker: [DEPLOY.md](DEPLOY.md#postgresql).

Create the role and the database (encoding `UTF8` with a UTF-8 locale that is not `C`: search depends on it and nothing
checks it):

```bash
# Linux
sudo -u postgres createuser --pwprompt awm
sudo -u postgres createdb -O awm -E UTF8 --locale=en_US.UTF-8 -T template0 awm
# Windows (PowerShell, in the bin folder; asks for the installer's postgres password)
# macOS: createuser --pwprompt awm, then createdb -O awm -E UTF8 awm
.\createuser.exe -U postgres --pwprompt awm
.\createdb.exe -U postgres -O awm -E UTF8 awm
```

Set the variable for the shell or service that runs `awm` (percent-encode special characters of the password):

```bash
export AWM_DATABASE_URL=postgres://awm:<password>@127.0.0.1:5432/awm        # Linux, macOS
```

```powershell
setx AWM_DATABASE_URL "postgres://awm:<password>@127.0.0.1:5432/awm"        # Windows; open a new terminal
```

`awm serve` creates the schema on its first start. A board in an `awm.db` file of an older release is moved with
`awm migrate-db` of `main` at `302c74ee`, the last release with SQLite; releases built before SQLite was removed
(AWM-910) use such a file unless `AWM_DATABASE_URL` is set.

## Files (GitHub Releases, marked pre-release)

Releases on <https://github.com/Mazek27/AgentWorkingManager/releases> are published by hand, tagged
`native-pre-<YYYYMMDD>-<short sha>` (the commit built, e.g. `native-pre-20261213-ef360cf`). They can lag behind `main`.
Pass the tag to `gh release download` (without one it skips pre-releases); `gh release list --repo
Mazek27/AgentWorkingManager` shows them. Each has:

| File | Platform |
| --- | --- |
| `awm-linux-x86_64` | Linux x86_64 (glibc) |
| `awm-windows-x86_64.exe` | Windows x86_64 (cross-built with mingw) |
| `SHA256SUMS` | checksums of both |

No embeddings (ADR-8): search is keyword only. The binary does not contain the web UI: point `AWM_STATIC_DIR` at a
built `packages/web/dist`, or put it as `web/` next to the executable (see README "Install & run").

## Install

Linux:

```bash
gh release download <tag> --repo Mazek27/AgentWorkingManager -p 'awm-linux-x86_64' -p SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS
install -m 755 awm-linux-x86_64 ~/.local/bin/awm
awm --help
```

Windows (PowerShell):

```powershell
gh release download <tag> --repo Mazek27/AgentWorkingManager -p 'awm-windows-x86_64.exe' -p SHA256SUMS
(Get-FileHash .\awm-windows-x86_64.exe -Algorithm SHA256).Hash   # compare with SHA256SUMS
Move-Item .\awm-windows-x86_64.exe $env:USERPROFILE\bin\awm.exe   # a folder on PATH
awm --help
```

## Build it yourself

`node scripts/build-release.mjs` (Linux binary with the native or Docker toolchain; Windows binary in the
`awm-rust-windows:dev` image from `scripts/rust-windows.Dockerfile`) writes `dist-release/` with `SHA256SUMS`.
It fails when a binary embeds the checkout or home path.

## Plugin

Nothing to change: the plugin works with the native `awm` on PATH (`awm init`, `awm task link-commit` in the git
hook). The deploy scripts build the same binary into the `awm:local` image (root `Dockerfile`).

## Plugin client

`awm-client` (`crates/awm-client`) is a second, small binary. It is the whole runtime of the plugin: every hook, the skill commands (`awm-lock`, `awm-wait`, `awm-orchestrate`, `awm-delegate`, `awm-tasks`, `awm-review`, `awm-handoff`, `awm-resume`, `awm-doc`, `awm-notify`, `awm-gate`, `awm-test`) and the statusline (`awm-status`). A machine that runs the plugin needs no Node.js.

- `plugin/client/awm.sh` (Linux, macOS, Git Bash) and `plugin/client/awm.ps1` (PowerShell) start it: `awm.sh <args>`
  runs `awm-client <args>` with the same stdin and exit code.
- `plugin/client/manifest.txt` pins the release tag and the SHA-256 of each file. The binary lives in
  `~/.awm/client/<tag>/` (`$AWM_HOME/client/<tag>/`) and is checked against the pinned sum on every start.
- Only `session-start` downloads (HTTPS, `curl`, at most 8 s), and `awm.sh install`, which does nothing else: `awm init
  --hooks` adds it on SessionStart when the chosen set has no `session-start`. When there is no usable binary, both show the
  user why ("AWM hooks are off: ..."); every other hook exits 0 at once, with the reason on stderr, and
  `push-gate` also shows the user that a push or PR was not checked. A skill command
  (`awm-*`) then exits 2 with the reason: exit 0 would say that it did its work (`awm-lock need`: "no lease needed").
  `awm-status` exits 0 and prints nothing.
- `awm.sh` and `awm.ps1` change together.
- The launcher sets `CLAUDE_PLUGIN_ROOT` to its own plugin folder when it is not set: skills and the statusline run
  without it, and the binary lives outside the plugin.
- Needed on the machine: `curl`, and `sha256sum` or `shasum`. macOS and Git for Windows ship them.
- After a plugin update in a running session (`/reload-plugins`) with a new client release, the hooks are off until the
  next `session-start` (a new or resumed session, `/clear`) has downloaded it.

Claude Code runs a hook command in `sh`, in Git Bash on Windows, or in PowerShell on Windows without Git Bash. One
command string that works in all three (in sh the PowerShell half is a comment; in PowerShell the sh half is a string
given to `Set-Variable`):

```text
set a \'; exec sh "${CLAUDE_PLUGIN_ROOT}/client/awm.sh" stop; #'; powershell -NoProfile -ExecutionPolicy Bypass -File "${CLAUDE_PLUGIN_ROOT}/client/awm.ps1" stop; exit $LASTEXITCODE
```

Give such a hook `"onFailure": "continue"`: without Git Bash, Claude Code blocks the tool call when a PreToolUse hook
exits with anything but 0 or 2.

### Old installs

- After a plugin update, start a new session or `/clear`: with only `/reload-plugins` the hooks stay off until the next session start has downloaded the client.
- `awm init` entries from before plugin 0.162 start `node` scripts that are gone: rerun `awm init`, which replaces the hook and statusline entries.
- An `awm` binary older than plugin 0.160 refuses the new `hooks.json` in `awm init --hooks`, and a new `awm` refuses an old plugin checkout.
- A statusline-only `awm init` shows nothing until a plugin session or `awm.sh install` has downloaded the client.
- A custom statusline script calls `sh <plugin>/client/awm.sh awm-status`.
- A Bash permission rule for `node .../awm-*.mjs` no longer matches: add one for `sh .../client/awm.sh`.

### Library and tests

`crates/awm-client/src` holds the logic. Plugins before 0.162 on the same machine still run Node and share the files in `~/.awm`, so the state files, outbox and locks stay compatible with them.

- `plugin/test` spawns the client binary. The vitest `globalSetup` builds it and its test tool `examples/probe` (needs cargo or Docker; `AWM_CLIENT_BIN` / `AWM_CLIENT_PROBE` override; without a toolchain those tests are skipped, and `AWM_REQUIRE_RUST=1` fails instead):

  ```bash
  pnpm --filter @awm/plugin exec vitest run test/client-state.test.mjs
  ```

- Behaviour to know: the client's outbox files are 0600 and a new `~/.awm` is 0700; on a redirect to another
  origin it sends only `accept` and `content-type`, and refuses the redirect when the request still has a body.
  `http` to `https` on the same host is another origin too: when the board redirects like that, `session-start` tells
  the user to put the `https` address in `AWM_MCP_URL` (until then writes stay in the outbox).
- For the skill commands: `awm-lock need` answers "cannot tell" (exit 2) for a `numberedLinePatterns` regex
  with lookaround, backreferences or `\p`; the lock file's queue directory is 0700 and refused when it is a link, and
  its files are only created, never written through a link; git runs without the repository's `core.fsmonitor` and
  hooks path.
- `awm-test`, `awm-gate` and `test-result` mask secrets in the output, failure names and commands they send to the board
  (what they print stays as it is). In the name of a failed test plain words after `auth: ` and the like stay
  (`auth: rejects x`), so that different tests stay apart; when in doubt the value is masked. A gate command killed by any signal
  fails.

### Releases

Tagged `client-v<version>` (the version in `crates/awm-client/Cargo.toml`), apart from the server's `native-pre-*`:

| File | Target | Run so far |
| --- | --- | --- |
| `awm-client-linux-x86_64` | static (musl) | Linux |
| `awm-client-linux-arm64` | static (musl) | under qemu |
| `awm-client-windows-x86_64.exe` | windows-gnu | under wine |
| `awm-client-macos-arm64` | macOS 11+, ad-hoc signed | not yet |
| `awm-client-macos-x86_64` | macOS 11+, unsigned | not yet |

To release: raise the version, run `node scripts/build-release.mjs --client` (cargo-zigbuild in the
`awm-rust-client:dev` image from `scripts/rust-client.Dockerfile`; prints sizes and start-up time, writes
`dist-release/client/` and the manifest), commit, push, then publish before the merge:

```bash
gh release create client-v<version> --repo Mazek27/AgentWorkingManager --target <pushed sha> --latest=false \
  --title "AWM plugin client <version>" dist-release/client/*
```

A published tag never gets other files: installed plugins pin its sums. `pnpm check` compares the manifest with the
crate version and refuses new sums under an old tag. The client must link no Apple framework (rustls with bundled roots,
no native-tls), so that the macOS files build without an Apple SDK.

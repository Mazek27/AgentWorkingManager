# Native `awm` binary

The server and CLI are one Rust binary, `awm` (`crates/awm-cli`); the Node server is gone. The plugin hooks stay
dependency-free Node scripts: they never run the `awm` binary, they only talk to the board over HTTP. The files
below are builds of `awm` for machines without a Rust toolchain. From a checkout, build it with
`node scripts/cargo.mjs build --release -p awm-cli` (-> `target/release/awm`).

## Files (GitHub Releases, marked pre-release)

Releases on <https://github.com/Mazek27/AgentWorkingManager/releases> are published by hand, tagged
`native-pre-<YYYYMMDD>-<short sha>` (the commit built, e.g. `native-pre-20261213-ef360cf`). They can lag behind `main`.
Pass the tag to `gh release download` (without one it skips pre-releases); `gh release list --repo
Mazek27/AgentWorkingManager` shows them. Each has:

| File | Platform |
| --- | --- |
| `awm-linux-x86_64` | Linux x86_64 (glibc) |
| `awm-windows-x86_64.exe` | Windows x86_64 (cross-built with mingw, bundled SQLite) |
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

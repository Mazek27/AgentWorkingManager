# Native `awm` binary (pre-cutover build)

The Rust rewrite of the server is not live yet. The Node `awm` (`packages/server/dist/cli.js`, npm bin) stays the
supported one until the cutover, and the plugin hooks stay dependency-free Node scripts: they never run the `awm`
binary, they only talk to the board over HTTP. The files below are **pre-release builds** of the Rust `awm` for
trying it out. Do not point production at them.

## Files (GitHub Releases, marked pre-release)

Tag `native-pre-<date>-<short sha>` on <https://github.com/Mazek27/AgentWorkingManager/releases>:

| File | Platform |
| --- | --- |
| `awm-linux-x86_64` | Linux x86_64 (glibc) |
| `awm-windows-x86_64.exe` | Windows x86_64 (cross-built with mingw, bundled SQLite) |
| `SHA256SUMS` | checksums of both |

No sqlite-vec and no embeddings (ADR-8): search is keyword only.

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

Nothing to change: the plugin works with either the Node or the native `awm` on PATH (`awm init`, `awm link-commit`
in the git hook). Switching the plugin or the deploy scripts to the native binary is part of the cutover (stage 9).

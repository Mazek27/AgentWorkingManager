# Cross-build image for awm.exe (x86_64-pc-windows-gnu) on a Linux host: `node scripts/build-release.mjs` builds it on
# first use. The mingw compiler lives in the image only (bundled SQLite, ring and aws-lc are C code). Keep the Rust
# version in step with rust-toolchain.toml.
FROM rust:1.99.1-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64 g++-mingw-w64-x86-64 cmake nasm \
    && rm -rf /var/lib/apt/lists/* \
    && rustup target add x86_64-pc-windows-gnu

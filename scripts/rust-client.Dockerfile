# Cross-build image for `awm-client` (all its targets) on a Linux host: `node scripts/build-release.mjs --client` builds
# it on first use. zig is the C compiler and linker of every target, macOS included (it ships the libSystem stubs, so no
# Apple SDK is needed as long as no framework is linked). Keep the Rust version in step with rust-toolchain.toml.
FROM rust:1.99.1-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3-pip && rm -rf /var/lib/apt/lists/* \
    && pip install --break-system-packages --no-cache-dir ziglang==0.17.1 cargo-zigbuild==0.25.1 \
    && rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl x86_64-pc-windows-gnu \
        x86_64-apple-darwin aarch64-apple-darwin

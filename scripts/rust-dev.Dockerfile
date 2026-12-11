# Build image for the Rust crates on a host without a C compiler: `node scripts/cargo.mjs` builds it on first use
# (docker build -t awm-rust:dev -f scripts/rust-dev.Dockerfile scripts). Keep the version in step with rust-toolchain.toml.
FROM rust:1.99.1-bookworm
RUN rustup component add clippy rustfmt

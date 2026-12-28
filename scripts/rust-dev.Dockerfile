# Build image for the Rust crates on a host without a C compiler: `node scripts/cargo.mjs` builds it on first use
# (docker build -t awm-rust:dev -f scripts/rust-dev.Dockerfile scripts). Keep the version in step with rust-toolchain.toml.
FROM rust:1.99.1-bookworm
RUN rustup component add clippy rustfmt
# pg_dump / pg_restore of the server's version, for the backup tests.
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-common \
  && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
  && apt-get install -y --no-install-recommends postgresql-client-17 && rm -rf /var/lib/apt/lists/*

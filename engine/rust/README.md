# Rust engine

The Node.js CLI runs the engine separately for each font family. The engine reads JSON from stdin
and writes JSON to stdout. Run these commands from `engine/rust`.

```sh
cargo build --locked --release
cargo test --locked --release
cargo clippy --locked --release --all-targets -- -D warnings
./target/release/geulzip-rust --info
```

After changing the engine, run `pnpm build` at the repository root to update the packaged
executable and its checksum.

## Font processing

- [main.rs](src/main.rs) checks source hashes and decodes each weight once with `woofwoof`.
- [hb.rs](src/hb.rs) calls the HarfBuzz C API. Threads share immutable faces and keep separate shaping buffers.
- [planner.rs](src/planner.rs) compares compressed sizes and checks shaping across subset boundaries.
- [audit.rs](src/audit.rs) compares character maps, outlines, advances, metrics, names and shaping clusters against the source.
- [variable.rs](src/variable.rs) checks Han shards and subsets against the master at weights 100 through 900 in steps of 100.

The Node.js CLI forwards `GEULZIP_QUALITY` to the engine. WOFF2 compression quality
ranges from 0 to 11 and defaults to 11.

## Updating HarfBuzz

[build.rs](build.rs) verifies the vendored archive and compiles `src/harfbuzz-subset.cc`
with C++17. No system HarfBuzz installation is required.

| File                                                                                                    | SHA-256                                                            |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [Upstream 15.2.0](https://github.com/harfbuzz/harfbuzz/releases/download/15.2.0/harfbuzz-15.2.0.tar.xz) | `e2ec49090744383cdbe7df808c1cedaafba06a97be8dc4211fe546ba585f12cb` |
| `vendor/harfbuzz-15.2.0.tar.gz`                                                                         | `dd383dd81ad44c7f56c71d58a8ff4c0d0e965be8a44de05ad27a3e1a7212e452` |

Verify the upstream archive, then run the following from its extracted root.

```sh
{
  echo COPYING
  find src -type f \( -name '*.cc' -o -name '*.hh' -o -name '*.h' -o -name COPYING \) | LC_ALL=C sort
} > hbfiles
COPYFILE_DISABLE=1 tar -cf - -T hbfiles | gzip -n > harfbuzz-15.2.0.tar.gz
```

Move the archive into `engine/rust/vendor/`. Tar metadata varies by platform, so update
the checksums here and in `build.rs`, then refresh the [notices](../../licenses/).

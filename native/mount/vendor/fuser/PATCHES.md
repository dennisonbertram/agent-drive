# Local patch: checked reply delivery results

This directory vendors `fuser` 0.19.0 as published on crates.io
(`fuser-0.19.0.crate`, sha256
`94a147f6d231dc1eddfe6e2ad35d6c3676a5bd6776d3975c8703ea4679f90cc3`; upstream
commit `893dfeb4854828ad7ea1d68c934fa6a6964061f7` per `.cargo_vcs_info.json`).
That checksum is the registry entry `native/mount/Cargo.lock` recorded at
base revision `52828ea`, before this patch. With the patch in place the
lockfile records fuser as a path package with no checksum, so this file is
the remaining link to the published archive.

Every file of the unpacked crate is kept unchanged except `src/reply.rs`
(below), including the packaged `Cargo.lock`, `Cargo.toml.orig` and
`.cargo_vcs_info.json`. Only the upstream agent-instruction files
`AGENTS.md` and `CLAUDE.md` were removed; Cargo does not need them. Cargo
ignores the packaged `Cargo.lock` when fuser builds as a dependency; it stays
so the tree matches the archive. The repository's `.prettierignore` excludes
this directory so formatting never rewrites upstream files.

To verify: download `fuser-0.19.0.crate`, check the sha256 above, unpack it,
and diff it against this directory. The only differences are `PATCHES.md`,
`src/reply.rs`, and the two removed instruction files.

It is wired in via `[patch.crates-io]` in `native/mount/Cargo.toml`.

## Delta vs upstream 0.19.0

All changes are confined to `src/reply.rs` and are purely additive:

- `ReplyRaw::try_send_ll_mut(&mut self, response) -> io::Result<()>` —
  the body of `send_ll_mut` minus the log-and-discard, returning the
  `ReplySender::send` result (`writev` on the `/dev/fuse` fd). The
  existing `send_ll_mut` now delegates to it and keeps logging, so all
  pre-existing reply methods behave identically.
- `ReplyWrite::written_result`, `ReplyCreate::created_result`, and
  `ReplyAttr::attr_result` — checked variants of `written`, `created`,
  and `attr` returning `io::Result<()>`. Same one-shot consumption
  (`self` by value, sender `take()`n); on send error the sender is
  consumed and `Drop` does not retry, matching upstream failure
  behavior.
- `#[cfg(test)] ReplySender::Fail` — test-only sender variant that
  always returns an injected `io::Error`, plus unit tests
  (`checked_write_reports_the_send_result`,
  `checked_attr_reports_the_send_result`,
  `checked_create_reports_the_send_result`) covering success and
  failure for each new method. Compiled out of production builds.

No unsafe code, no public API changes or removals, no behavioral change
to existing methods.

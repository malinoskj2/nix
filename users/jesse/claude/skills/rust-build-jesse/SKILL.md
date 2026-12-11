---
name: rust-build-jesse
description: Implement or refactor Rust code using the active repository's requirements, domain rules and verification workflow. Use for requested Rust code changes; use rust-review-jesse for review-only work.
---

# Rust build

Use the task from `$ARGUMENTS` when present; otherwise use the request or
delegation. Complete the requested implementation and verification. Explicit
requirements and repository instructions take precedence over this guidance.

## Establish the change

- Inspect the working tree and preserve unrelated changes.
- Read the workspace manifests and the owning module, relevant callers and
  nearby tests. Use the versions and features the lockfile and manifests select.
- Read only the applicable sections of project standards, architecture documents
  and decision records.
- Translate the request into observable behavior, including material failure,
  restart, cancellation and compatibility behavior. Resolve routine choices from
  repository evidence; ask only when an unresolved product choice changes the
  outcome.

## Lints

Run `rust-lints` at the workspace root and fix its findings in the code you
changed. It applies the shared lint levels, `clippy.toml` and Dylint library to
any Cargo project without editing it (it needs an up-to-date `Cargo.lock`),
keeps each member's own levels and lists where they differ. Exit status 0 is
clean, 1 findings, 2 a build or tool failure; `--json` gives a machine-readable
report, and `--paths` prints the rule sources. Every mechanical rule lives
there, so the standards below cover only judgement. Suppress a justified
finding with `#[expect(lint, reason = "...")]`, or
`#[cfg_attr(dylint_lib = "jesse_lints", expect(lint, reason = "..."))]` for a
Dylint lint.

When establishing a project's lint policy, paste `lints.toml` into
`[workspace.lints]`, copy `clippy.toml`, and allow only the pedantic lints the
project deliberately rejects. CI runs `cargo fmt --check`,
`cargo clippy --locked --all-targets` and `cargo test --locked` with warnings
denied, `cargo deny check bans`, and the declared `rust-version` in its own job.
Do not impose this policy on an existing project as unrelated work.

# Standards

`rust-review-jesse` and `rust-design-jesse` apply this section as written.

## Project structure

Use a single package with a library and thin binary entry points, or a Cargo
workspace of focused crates. Start with one package; split when independent
consumers, dependency boundaries or distinct responsibilities justify it. Keep
business logic out of `main.rs`, which holds configuration, wiring, invocation
and error reporting. Organize modules by domain responsibility and nest module
directories as a domain grows. In a workspace, keep dependencies acyclic, keep
domain crates independent of entry points and infrastructure, and put shared
versions in `[workspace.dependencies]`. Do not turn a focused change into a
repository-wide reorganization.

Keep platform-specific code in modules gated at the OS or driver boundary, with
their `[target.'cfg(...)'.dependencies]`, so domain logic, parsers, storage and
workers build and test on every development and CI platform.

## Ownership

- Keep parsing, transport and lifecycle details under their owning feature, and
  types, errors, constants and helpers with their owner behind a small public
  API.
- Separate decisions from effects: policy takes observations and returns typed
  decisions, testable without I/O.
- Align state with resource lifetimes: a connection owns its parser, partial
  input and schedule, and a reconnect explicitly resets other cached
  observations.
- Make ownership express who may retain or mutate data; pass owned values
  across spawned tasks and other long-lived boundaries.
- When nesting gets deep, look for a missing abstraction that should own the
  rules or state before reaching for guard clauses. Add a trait only for a real
  capability boundary, caller-selected behavior or a useful test seam; avoid
  pass-through layers.

## Conditional checks

Every conditional should select behavior, enforce an invariant or handle a
possible failure. Drop checks already guaranteed by a parser, validated type,
preceding branch or resource ownership, unless the guarantee can change before
use; trace callers, state transitions and error, restart and shutdown paths
before calling one redundant. Keep input validation, overflow and capacity
checks, deadlines and cleanup guards. Never replace a necessary check with
`expect`, or add an abstraction merely to remove an `if`.

## Fixed strings

Name long fixed text and repeated semantic identifiers (filenames, registry
values, protocol names) as `const &str` with their owning feature; keep one-off
labels and error messages beside their use. Keep changeable configuration apart
from fixed text. Use `static` only for a stable address, shared state or large
data. Do not add runtime templating, string replacement or lazy allocation
solely to centralize text.

## Dependencies

Crate bans live in `deny.toml` next to this file, with `use-instead` naming the
preferred crate; the `dispreferred_crate` lint covers preferred crates that are
too common as transitive dependencies to ban. A project without a `deny.toml`
starts from this template. Allow a legitimate transitive use through the entry's
`wrappers`, never by deleting the ban, and record boundaries the same way (e.g.
`anyhow` only in the application crate). When adopting the template, a failing
ban is a choice to assess, not a mandate to migrate: keep a suitable existing
choice by removing the entry with a comment giving the reason. If cargo-deny is
unavailable, report the gap rather than claiming a pass.

Before hand-writing a solution to a problem that is not project-specific (a
standard format, protocol, algorithm, data structure or platform API), look for
an established crate: wide adoption, active maintenance, use by well-known
projects or a recognized maintainer. Prefer the standard library or a crate
already in the graph, and keep the code when the crate would add far more than
the task needs. Check any crate's upstream maintenance, MSRV, platforms and
features before adding it, preferred crates included; a quiet release history
alone is not abandonment. Do not add a little-adopted crate; mention a
promising one with its evidence and proceed without it unless approved. Add only
the crates and features needed, and do not migrate suitable existing choices as
unrelated work.

## Nix packaging

Package a Rust project in a Nix flake with
[crane](https://github.com/ipetkov/crane), never `rustPlatform.buildRustPackage`.
Build the dependencies once with `craneLib.buildDepsOnly` and pass the result as
`cargoArtifacts` to the package (`craneLib.buildPackage`) and to the
`craneLib.cargoClippy`, `cargoTest` and `cargoDoc` checks, so a code-only change
does not recompile every dependency. Give all of them the same `src`, toolchain
and build arguments, or the artifacts are not reused.

## Errors

`thiserror` and `anyhow` are required, even where existing code does otherwise.
Derive `thiserror` types for domain, adapter and reusable-library errors, with
`#[from]` or `#[source]` where the chain matters. Use `anyhow::Result` with
actionable `Context` at executable and report-only orchestration boundaries.
Keep a typed error until the last caller that matches on it; a library without a
report-only boundary needs no `anyhow`. Return errors with enough structure for
callers to choose policy, and test the rendered chain where users see it.

Prefer a non-panicking form to `expect`: destructuring instead of indexing,
`get_or_insert_with`, `try_from` with a returned error, checked arithmetic or a
`const` computation. Keep `expect` for invariants the types cannot express, with
a message stating the invariant.

## Types and enums

- Model closed sets of states, outcomes and choices as enums whose variants
  carry only the data valid in that variant. Replace a status field plus
  optional fields that only some states set with variants such as
  `Starting(Running)`, `Recording(Running)` and `Paused`; give data several
  variants share an accessor such as `fn running(&self) -> Option<&Running>`.
- Match domain enums exhaustively where the match makes a decision, including
  enums from another crate of the workspace, which `local_enum_wildcard_arm`
  doesn't see.
- Return an outcome enum (`Fresh`, `Unchanged`, `Resized`) from an operation
  with several meaningful results instead of a `bool`, a sentinel or an error
  used as control flow. Keep `Result` for failures.
- Use newtypes and validated constructors for invariants that should survive
  refactoring. Preserve missing, stale, approximate and derived states, and
  missing versus zero, when the domain cares; never invent a value to simplify
  a type.
- Store money and other exact quantities without binary floating point, and
  carry units, currency, scale, provenance or observation time when needed.

## Boundaries

- Parse external representations at adapter boundaries into domain values;
  keep wire formats, persistence rows and domain values apart.
- Keep persisted formats readable across versions: reject invalid values while
  parsing, give added fields defaults for older files, and tolerate unknown
  fields from newer ones. Test both directions when a stored format changes.
- For a full-featured application CLI, use the established parser, else `clap`
  derive: `Parser`, `Subcommand`, `Args`, `ValueEnum` and typed value parsers,
  with parser constraints for syntax relationships, so invalid input is rejected
  before databases, network clients or workers start. Semantic validation that
  needs application state stays in the application.
- Bound network bodies, deadlines, retries and backoff, concurrency, queues,
  pool acquisition and result sets. Every spawned task has an owner, a shutdown
  path and a join; cancellation and partial failure are normal behavior.
- Keep related writes and read-check-write invariants in one transaction, with
  network work outside it unless the repository documents otherwise. Make
  unsafe partial use hard for callers.

## Unsafe code and FFI

Enable `unsafe_code` only in modules that cross an FFI or OS boundary, keep the
code above them safe, and prefer maintained safe wrappers (`rustix`, `bytemuck`,
the platform's wrapper crate) to hand-written bindings.

- Wrap every foreign handle, allocation and registration in an owning type whose
  `Drop` releases it. Tie function pointers and objects from a loaded library to
  its lifetime, through a borrow or shared ownership.
- Encode thread affinity in the type: a guard for a thread-bound context or
  apartment is `!Send`.
- Check `#[repr(C)]` layouts and versioned structure sizes against the foreign
  headers with `const _: () = assert!(...)`, `size_of` and `offset_of!`.
- When teardown cannot prove the foreign side has finished with a resource,
  leak it rather than free memory that may still be in use.

## Layout

Within functions, separate meaningful steps (validation, preparation, effects,
results) with a single blank line, keeping tightly related statements together
and short functions compact.

# Implement

Make the smallest coherent change that delivers the behavior through its real
entry point, domain logic and persistence or external boundary, following the
standards above and the repository's established libraries and module
ownership.

## Verify

Test observable behavior and the material failures introduced or changed: focused
unit tests for domain logic, and the repository's real integration setup for
database, process or protocol semantics. Exercise a batch beyond its chunk size
when batching changes. Test CLI grammar with `try_parse_from` (or the parser's
equivalent) rather than spawning the application; use `assert_cmd` when exit
status or output is the contract, and `trycmd` only for a large stable matrix.

Discover required checks from CI, the task runner and scripts, and run those
relevant to the change: normally formatting, Clippy with the repository's
warning policy, `rust-lints`, focused tests and the broader target CI requires,
plus architectural checks and measured baselines the project defines. Do not
claim a check passed when its service, fixture or toolchain was unavailable.

Read the final diff for requirement coverage and accidental scope. Report the
behavior changed, checks run and any material limitation.

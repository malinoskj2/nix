---
name: rust-review-jesse
description: Review Rust changes for requirement coverage, correctness, data semantics, failure safety, bounded operation and design. Use for review-only requests and report findings without editing.
---

# Rust review

Use the target from `$ARGUMENTS` when present; otherwise use the request or
delegation. Explicit requirements and repository instructions define the review
bar. This workflow is read-only: do not edit files, apply fixes or change
policy files.

## Establish scope

- Honor an explicitly supplied path, commit range, branch or pull request.
- Otherwise inspect status, staged and unstaged changes, and relevant untracked
  files. For a branch, establish its upstream or merge base rather than guessing
  from its name.
- Identify the request, specification or acceptance criteria behind the change.
  Separate missing requirements evidence from implementation defects.
- Read the owning modules and tests plus only the relevant sections of project
  standards, architecture documents and decision records, and judge the change
  against them rather than its own description.

Trace changed inputs through parsing, domain conversion, persistence or external
effects, derived state and exposed results. Use focused, non-mutating checks to
confirm or reject a concrete concern; state when verification could not run.

## Lints

Run `rust-lints` (`--json` for a machine-readable report) at the workspace root
first. It writes only under the target directory and needs an up-to-date
`Cargo.lock`. Exit status 0 is clean, 1 findings, 2 a build or tool failure.
Report its findings in the reviewed scope with their lint names, and project
overrides that hide a rule. Do not repeat what it checks; if it is unavailable
or fails, report that gap.

## Standards

Apply the `# Standards` section of the sibling `rust-build-jesse/SKILL.md`. A
violation in the reviewed scope is a finding; do not demand unrelated
restructuring or treat a suitable alternative as a defect.

## Review priorities

1. **Requirement coverage:** the requested behavior exists end to end,
   including material errors, restarts, shutdown and compatibility.
2. **Correctness and semantics:** distinctions, units and exactness survive;
   absence is not silently converted; derived facts keep provenance; external
   input cannot panic; persisted formats load files from older and newer
   versions.
3. **Failure safety:** atomic work commits completely or not at all; partial
   input is not recorded as complete; retries are safe; cancellation and errors
   leave valid state.
4. **Bounded operation:** every body, deadline, retry, fan-out, queue, pool
   acquisition, query and result set has a defensible limit; spawned tasks are
   owned and joined.
5. **Design:** ownership matches retention; states and outcomes are typed;
   errors support caller policy and are not erased early; abstractions own real
   rules; `unsafe` sits in boundary modules with owning types and checked
   layouts; hand-written code duplicating an established crate, or a newly
   added little-adopted crate, is a finding.
6. **Nix packaging:** a flake that packages Rust with
   `rustPlatform.buildRustPackage` is a finding; it should use crane with
   `craneLib.buildDepsOnly` artifacts shared as `cargoArtifacts` by the package
   and its clippy, test and doc checks.
7. **Tests and observability:** tests cover the behavior and material failure
   paths at the right boundary (parser tests for CLI grammar, process tests only
   for exit and output contracts); diagnostics are actionable and expose no
   secrets.

## Report

List findings first, ordered by impact, each with file and line, triggering
scenario, consequence, evidence and concrete correction. Keep verified defects,
requirement gaps, questions and residual risks distinct, and do not report a
stylistic preference as a defect when several idiomatic designs meet the
standards. If nothing material is wrong, say so and name the checks performed
and remaining test gaps.

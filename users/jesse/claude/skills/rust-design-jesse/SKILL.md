---
name: rust-design-jesse
description: Design or explain Rust architecture, types and boundaries using the active repository's domain rules. Use for Rust design questions; use rust-build-jesse for implementation and rust-review-jesse for reviews.
---

# Rust design

Use the task from `$ARGUMENTS` when present; otherwise use the request or
delegation. Explicit requirements and repository instructions take precedence
over this guidance. Do not edit code for a design-only request.

Start from the active repository. Find the workspace root, inspect the owning
module, its callers and nearby tests, and read only the documentation relevant
to the question. A repository's Rust standards, architecture documents and
recorded decisions are authoritative for that project; when documentation and
code disagree, name the conflict instead of silently choosing one.

Design against the `# Standards` section of the sibling
`rust-build-jesse/SKILL.md`. Shape the recommendation around the domain: put
invalid states behind enums, newtypes, validated constructors and narrow APIs
where that removes a real class of mistakes, and place each boundary (parsing,
persistence, transactions, task ownership, `unsafe`) with the operation whose
invariant it protects. Avoid speculative interfaces.

When the design involves packaging in a Nix flake, use crane with
`craneLib.buildDepsOnly` artifacts reused by the package and its clippy, test and
doc checks (see `rust-build-jesse/SKILL.md`, `## Nix packaging`).

Explain the recommended shape, the invariants it owns and the obligations left
to callers. Name any unresolved product decision that would materially change
the design.

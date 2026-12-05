use clippy_utils::diagnostics::span_lint_and_help;
use clippy_utils::is_in_test;
use rustc_hir::def::{DefKind, Res};
use rustc_hir::def_id::CRATE_DEF_INDEX;
use rustc_hir::{HirId, Path};
use rustc_lint::{LateContext, LateLintPass};
use dylint_linting::{declare_lint, impl_lint_pass};
use rustc_span::Span;
use rustc_data_structures::fx::FxHashSet;

declare_lint! {
    /// ### What it does
    /// Flags a path written through a crate the shared policy prefers another crate to:
    /// `nix` (use `rustix`), `chrono` (`time`), `nom` (`winnow`), `getopts` (`clap`), and `dirs`
    /// or `directories` (`xdg`).
    ///
    /// ### Why is this bad?
    /// These crates are common transitive dependencies, so cargo-deny cannot ban them, but code
    /// in the workspace should use the preferred crate. A suitable existing choice can be kept
    /// with a crate-level `expect` giving the reason.
    ///
    /// ### Example
    /// ```rust
    /// use chrono::Utc;
    /// ```
    /// Use instead: `time::OffsetDateTime`.
    pub DISPREFERRED_CRATE,
    Warn,
    "path through a crate the shared policy prefers another crate to"
}

#[derive(Default)]
pub struct DispreferredCrate {
    seen: FxHashSet<Span>,
}

impl_lint_pass!(DispreferredCrate => [DISPREFERRED_CRATE]);

const PREFERRED: &[(&str, &str)] = &[
    ("nix", "rustix"),
    ("chrono", "time"),
    ("nom", "winnow"),
    ("getopts", "clap"),
    ("dirs", "xdg"),
    ("directories", "xdg"),
];

impl<'tcx> LateLintPass<'tcx> for DispreferredCrate {
    fn check_path(&mut self, cx: &LateContext<'tcx>, path: &Path<'tcx>, id: HirId) {
        let Some(first) = path.segments.iter().find(|segment| !segment.ident.is_path_segment_keyword()) else {
            return;
        };
        let Res::Def(DefKind::Mod, def_id) = first.res else {
            return;
        };
        if def_id.is_local() || def_id.index != CRATE_DEF_INDEX || first.ident.span.from_expansion() {
            return;
        }
        let krate = cx.tcx.crate_name(def_id.krate);
        let Some((name, preferred)) = PREFERRED.iter().find(|(name, _)| krate.as_str() == *name) else {
            return;
        };
        if is_in_test(cx.tcx, id) || !self.seen.insert(first.ident.span) {
            return;
        }
        span_lint_and_help(
            cx,
            DISPREFERRED_CRATE,
            first.ident.span,
            format!("`{name}` is used where the shared policy prefers `{preferred}`"),
            None,
            format!(
                "use `{preferred}`, or keep `{name}` with a crate-level `expect` stating why it suits this project"
            ),
        );
    }
}

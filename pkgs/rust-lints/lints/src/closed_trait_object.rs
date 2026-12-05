use clippy_utils::diagnostics::span_lint_hir_and_then;
use clippy_utils::is_in_test;
use rustc_hir::def_id::LocalDefId;
use rustc_hir::{Ty, TyKind};
use rustc_lint::{LateContext, LateLintPass, LintContext};
use rustc_middle::ty::GenericParamDefKind;
use dylint_linting::{declare_lint, impl_lint_pass};
use rustc_data_structures::fx::FxIndexSet;

declare_lint! {
    /// ### What it does
    /// Flags a trait used as `dyn Trait` when the trait is not exported from the crate and
    /// every implementation is for a concrete type, so the crate owns the whole set of
    /// implementations.
    ///
    /// ### Why is this bad?
    /// A closed set of implementations is an enum: matching on it is exhaustive, adding a case
    /// points at every decision that depends on it, and no allocation or vtable is needed.
    /// A trait object suits implementations callers supply.
    ///
    /// Traits with a generic implementation, which erase a type or const parameter, and traits with an
    /// implementation in test code, which serve as a test seam, are exempt. The lint reports only
    /// when the crate is built as a test harness, where those implementations are visible;
    /// rust-lints lints every target.
    ///
    /// ### Example
    /// ```rust
    /// trait Shape { fn area(&self) -> f64; }
    /// struct Circle(f64);
    /// struct Square(f64);
    /// impl Shape for Circle { fn area(&self) -> f64 { 3.14 * self.0 * self.0 } }
    /// impl Shape for Square { fn area(&self) -> f64 { self.0 * self.0 } }
    /// fn total(shapes: &[Box<dyn Shape>]) -> f64 { shapes.iter().map(|s| s.area()).sum() }
    /// ```
    /// Use instead: `enum Shape { Circle(f64), Square(f64) }`.
    pub CLOSED_TRAIT_OBJECT,
    Warn,
    "trait object over a closed set of crate-owned implementations"
}

#[derive(Default)]
pub struct ClosedTraitObject {
    traits: FxIndexSet<LocalDefId>,
}

impl_lint_pass!(ClosedTraitObject => [CLOSED_TRAIT_OBJECT]);

impl<'tcx> LateLintPass<'tcx> for ClosedTraitObject {
    fn check_ty(&mut self, cx: &LateContext<'tcx>, ty: &'tcx Ty<'tcx, rustc_hir::AmbigArg>) {
        let TyKind::TraitObject(bounds, _) = ty.kind else {
            return;
        };
        if ty.span.from_expansion() || is_in_test(cx.tcx, ty.hir_id) {
            return;
        }
        for bound in bounds {
            if let Some(def_id) = bound.trait_ref.trait_def_id()
                && let Some(local) = def_id.as_local()
            {
                self.traits.insert(local);
            }
        }
    }

    fn check_crate_post(&mut self, cx: &LateContext<'tcx>) {
        if !cx.sess().opts.test {
            return;
        }
        for &local in &self.traits {
            if cx.effective_visibilities.is_exported(local) {
                continue;
            }
            let impls: Vec<_> = cx.tcx.all_impls(local.to_def_id()).collect();
            let open = impls.iter().any(|&impl_id| {
                let generic = cx
                    .tcx
                    .generics_of(impl_id)
                    .own_params
                    .iter()
                    .any(|param| {
                        matches!(param.kind, GenericParamDefKind::Type { .. } | GenericParamDefKind::Const { .. })
                    });
                generic
                    || impl_id
                        .as_local()
                        .is_some_and(|local| is_in_test(cx.tcx, cx.tcx.local_def_id_to_hir_id(local)))
            });
            if impls.is_empty() || open {
                continue;
            }
            let hir_id = cx.tcx.local_def_id_to_hir_id(local);
            let span = cx.tcx.def_ident_span(local).unwrap_or_else(|| cx.tcx.def_span(local));
            let name = cx.tcx.item_name(local.to_def_id());
            span_lint_hir_and_then(
                cx,
                CLOSED_TRAIT_OBJECT,
                hir_id,
                span,
                format!(
                    "`dyn {name}` dispatches over a closed set of {} implementation{}",
                    impls.len(),
                    if impls.len() == 1 { "" } else { "s" }
                ),
                |diag| {
                    diag.help(
                        "model the set as an enum, or export the trait if callers supply implementations",
                    );
                },
            );
        }
    }
}

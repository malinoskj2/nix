use clippy_utils::diagnostics::span_lint_hir_and_then;
use clippy_utils::is_in_test;
use rustc_attr_ir::{CfgEntry, find_attr};
use rustc_hir::{Arm, Expr, ExprKind, HirId, Stmt, StmtKind};
use rustc_lint::{LateContext, LateLintPass};
use dylint_linting::{declare_lint, declare_lint_pass};
use rustc_span::{Span, Symbol};

declare_lint! {
    /// ### What it does
    /// Flags a `#[cfg(...)]` naming the target platform (`unix`, `windows`, `target_os`,
    /// `target_family`, `target_arch`, `target_env` or `target_vendor`) on a statement, match
    /// arm or struct field expression inside a function body.
    ///
    /// ### Why is this bad?
    /// Platform branches scattered through shared logic make that logic build and behave
    /// differently per platform, and the branch for the other platform is never compiled or
    /// tested on this one. Gate a whole module, with its target-specific dependencies, at the
    /// OS or driver boundary and call it through one interface.
    ///
    /// Only the branch configured for the current target is visible to the lint.
    ///
    /// ### Example
    /// ```rust
    /// fn config_dir() -> PathBuf {
    ///     #[cfg(unix)]
    ///     let base = unix_base();
    ///     #[cfg(windows)]
    ///     let base = windows_base();
    ///     base.join("app")
    /// }
    /// ```
    /// Use instead: a `#[cfg(unix)] mod platform;` and `#[cfg(windows)] mod platform;` pair
    /// with the same functions.
    pub PLATFORM_CFG_IN_FN,
    Warn,
    "platform `cfg` inside a function body"
}

declare_lint_pass!(PlatformCfgInFn => [PLATFORM_CFG_IN_FN]);

const PLATFORM_NAMES: &[&str] = &[
    "unix",
    "windows",
    "target_os",
    "target_family",
    "target_arch",
    "target_env",
    "target_vendor",
];

fn names_platform(cfg: &CfgEntry) -> bool {
    match cfg {
        CfgEntry::All(entries, _) | CfgEntry::Any(entries, _) => entries.iter().any(names_platform),
        CfgEntry::Not(entry, _) => names_platform(entry),
        CfgEntry::NameValue { name, .. } => is_platform(*name),
        _ => false,
    }
}

fn is_platform(name: Symbol) -> bool {
    PLATFORM_NAMES.contains(&name.as_str())
}

fn platform_cfg(cx: &LateContext<'_>, id: HirId) -> bool {
    find_attr!(cx.tcx, id, CfgTrace(cfgs) => cfgs)
        .is_some_and(|cfgs| cfgs.iter().any(|(cfg, _)| names_platform(cfg)))
}

fn report(cx: &LateContext<'_>, id: HirId, span: Span) {
    if span.from_expansion() || !platform_cfg(cx, id) || is_in_test(cx.tcx, id) {
        return;
    }
    span_lint_hir_and_then(
        cx,
        PLATFORM_CFG_IN_FN,
        id,
        span,
        "platform `cfg` inside a function body",
        |diag| {
            diag.help(
                "move each platform's code into a module gated at the OS boundary and call it through one interface",
            );
        },
    );
}

impl<'tcx> LateLintPass<'tcx> for PlatformCfgInFn {
    fn check_stmt(&mut self, cx: &LateContext<'tcx>, stmt: &'tcx Stmt<'tcx>) {
        let id = match stmt.kind {
            StmtKind::Let(local) => local.hir_id,
            StmtKind::Expr(expr) | StmtKind::Semi(expr) => expr.hir_id,
            StmtKind::Item(item) => item.hir_id(),
        };
        report(cx, id, stmt.span);
    }

    fn check_arm(&mut self, cx: &LateContext<'tcx>, arm: &'tcx Arm<'tcx>) {
        report(cx, arm.hir_id, arm.span);
    }

    fn check_expr(&mut self, cx: &LateContext<'tcx>, expr: &'tcx Expr<'tcx>) {
        if let ExprKind::Struct(_, fields, _) = expr.kind {
            for field in fields {
                report(cx, field.hir_id, field.span);
            }
        }
    }
}

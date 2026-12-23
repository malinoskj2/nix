"""Regression coverage for native migration boundaries, without contacting Orca."""

import unittest
from unittest.mock import patch

from reconcile import OrcaError, reconcile_bases, reconcile_plugins, uninstall_retired


class PluginMigration(unittest.TestCase):
    def test_identity_consent_and_idempotence(self):
        desired = {"chron0.discord-presence": "/nix/store/pinned/discord"}
        request = {
            "code": "approval_required",
            "data": {"pluginKey": "chron0.discord-presence", "approvalFingerprint": "ap1-exact"},
        }
        with patch("reconcile.call", side_effect=[{"plugins": []}, OrcaError(request), {}]) as cli:
            reconcile_plugins("orca", desired)
            self.assertEqual(
                cli.call_args.args,
                ("orca", "plugin", "install", desired["chron0.discord-presence"], "--approve", "ap1-exact"),
            )
        installed = {
            "pluginKey": "chron0.discord-presence",
            "source": {"kind": "local-path", "reference": desired["chron0.discord-presence"]},
        }
        with patch("reconcile.call", return_value={"plugins": [installed]}) as cli:
            reconcile_plugins("orca", desired)
            self.assertEqual(cli.call_count, 1)

    def test_disabled_and_development_overrides_are_untouched(self):
        plugins = [
            {"pluginKey": "chron0.discord-presence", "status": "disabled"},
            {"pluginKey": "local.catppuccin-mocha", "isDev": True},
        ]
        with patch("reconcile.call", return_value={"plugins": plugins}) as cli:
            reconcile_plugins("orca", {p["pluginKey"]: "/new/store/path" for p in plugins})
            self.assertEqual(cli.call_count, 1)

    def test_never_approves_another_identity(self):
        request = {
            "code": "approval_required",
            "data": {"pluginKey": "other.plugin", "approvalFingerprint": "ap1-other"},
        }
        with patch("reconcile.call", side_effect=[{"plugins": []}, OrcaError(request)]) as cli:
            with self.assertRaises(OrcaError):
                reconcile_plugins("orca", {"chron0.discord-presence": "/store/discord"})
            self.assertEqual(cli.call_count, 2)

    def test_runtime_failure_propagates_for_timer_retry(self):
        with patch("reconcile.call", side_effect=OrcaError({"code": "runtime_unavailable"})):
            with self.assertRaises(OrcaError):
                reconcile_plugins("orca", {"chron0.discord-presence": "/store/discord"})

    def test_uninstalls_only_retired_copies_that_nix_installed(self):
        key = "etherll.usage-insights"

        def plugin(reference, plugin_key=key, kind="local-path", **extra):
            return {"pluginKey": plugin_key, "source": {"kind": kind, "reference": reference}, **extra}

        for installed, uninstalled in [
            (plugin(f"/nix/store/x-orca-ade/share/orca-ade/plugins/{key}"), True),
            (plugin(f"/nix/store/x-orca-ade/share/orca-ade/plugins/{key}", status="disabled"), True),
            (plugin(f"/home/jesse/.config/orca/plugins/{key}/0123abcd"), True),
            (plugin("https://github.com/Etherll/orca-usage-insights", kind="git"), False),
            (plugin("/home/jesse/projects/orca-usage-insights"), False),
            (plugin(f"/src/plugins/{key}", isDev=True), False),
            (plugin("/nix/store/x/plugins/chron0.discord-presence", "chron0.discord-presence"), False),
        ]:
            with (
                self.subTest(installed=installed),
                patch("reconcile.call", side_effect=[{"plugins": [installed]}, {}]) as cli,
            ):
                uninstall_retired("orca", [key])
                self.assertEqual(cli.call_count, 2 if uninstalled else 1)
                if uninstalled:
                    self.assertEqual(cli.call_args.args, ("orca", "plugin", "uninstall", key))


class BaseMigration(unittest.TestCase):
    def test_only_unset_local_declared_repo_is_seeded_once(self):
        repos = [
            {"id": "nix", "path": "/home/jesse/nix"},
            {"id": "custom", "path": "/custom", "worktreeBaseRef": "release"},
            {"id": "remote", "path": "/home/jesse/nix", "connectionId": "ssh:mac"},
            {"id": "runtime", "path": "/home/jesse/nix", "executionHostId": "runtime:server"},
            {"id": "other", "path": "/other"},
        ]
        initialized = set()
        with (
            patch("reconcile.call", side_effect=[{"repos": repos}, {"repo": repos[0]}, {}]) as cli,
            patch("reconcile.subprocess.run") as git,
        ):
            git.return_value.returncode = 0
            reconcile_bases("orca", {"/home/jesse/nix": "main", "/custom": "main"}, initialized)
            self.assertEqual(cli.call_count, 3)
            self.assertEqual(cli.call_args.args[-4:], ("--repo", "id:nix", "--ref", "main"))
        self.assertEqual(initialized, {"nix", "custom"})
        with patch("reconcile.call", return_value={"repos": repos}) as cli:
            reconcile_bases("orca", {"/home/jesse/nix": "main", "/custom": "main"}, initialized)
            self.assertEqual(cli.call_count, 1)

    def test_recheck_preserves_a_concurrent_custom_choice(self):
        repos = [{"id": "nix", "path": "/home/jesse/nix"}]
        with (
            patch("reconcile.call", side_effect=[{"repos": repos}, {"repo": {"worktreeBaseRef": "release"}}]) as cli,
            patch("reconcile.subprocess.run") as git,
        ):
            git.return_value.returncode = 0
            reconcile_bases("orca", {"/home/jesse/nix": "main"}, set())
            self.assertEqual(cli.call_count, 2)


if __name__ == "__main__":
    unittest.main()

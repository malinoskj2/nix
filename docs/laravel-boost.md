# Laravel Boost

[Laravel Boost](https://laravel.com/docs/boost) is an MCP server that a Laravel
project installs for itself. It gives agents the project's database schema, logs,
Tinker and documentation for the versions it uses. In `home`'s agent sandbox,
Claude Code, Codex, OpenCode, Antigravity and Grok all have a `laravel-boost` server
that offers no tools until you opt in for the session's folder.

Boost runs the project's code, so it only works in the sandbox. Agents on the
host don't have the server. If someone starts its launcher there anyway, it
offers no tools and runs neither PHP nor Composer.

## Add Boost to a project

Do this once per project, in a sandbox. The image has no PHP or Composer, so
bring them unless the project's dev shell already does:

```sh
nix shell 'nixpkgs#php' 'nixpkgs#phpPackages.composer'
composer require laravel/boost --dev
```

Commit `composer.json` and `composer.lock`. To allow automatic discovery, add the
project's exact physical directory to `trustedBoostProjects` in
[`package.nix`](../pkgs/mcp/laravel-boost-mcp/package.nix), for example
`trustedBoostProjects ? [ "/home/jesse/projects/example" ]`. The default list is
empty. After deploying the updated sandbox, start a new session in that folder.

Approval covers **any code checked out at that path**, including the project's
PHP and dependencies. Keep review checkouts in separate, unlisted directories.
Subdirectories and other worktrees need their own approval and `composer install`.
Project files and environment variables cannot grant approval.

`php artisan boost:install --guidelines --skills` also adds Boost's guidelines
and skills to the project, if you want them. Leave out `--mcp`: it writes a
project configuration that makes agents on the host run the project's PHP too.

## When it runs

The launcher looks for `artisan`, `vendor/autoload.php` and
`vendor/laravel/boost/composer.json` in the session's folder. It only checks that
these files exist. Without all three it offers no tools and exits with the session.

Boost's tools depend on the project, so no build can list them in advance. An
agent asks for the list as it starts, and that runs `php artisan boost:mcp` once
and stops it again. The first tool call starts it for the rest of the session.

It uses the `php` on `PATH`, as in a project's dev shell, and nixpkgs' default PHP
otherwise. Boost only starts when `APP_ENV` is `local` or `APP_DEBUG` is on. If it
fails to start, the agent gets an error in place of the list, and the MCP log has
Laravel's own message.

Boost's documentation search needs `boost.laravel.com`, which isn't in the
[egress proxy's list](agent-egress.md) yet. Only `enforce` mode would block it.

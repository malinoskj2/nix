# shellcheck shell=bash
no_tools() {
  exec "$MCP_LAZY" --manifest "$MANIFESTS/no-tools.json" -- "$FALSE"
}

# Everything up to the last line only looks at files, so finding out never runs a project's code.
[[ -e $CONTAINER_MARKER ]] || no_tools
[[ -f artisan && -f vendor/autoload.php && -f vendor/laravel/boost/composer.json ]] || no_tools

# A dev shell's PHP is the one the project chose.
php=$(type -P php) || php=$FALLBACK_PHP
exec "$MCP_LAZY" --manifest "$MANIFESTS/laravel-boost.json" -- "$php" artisan boost:mcp

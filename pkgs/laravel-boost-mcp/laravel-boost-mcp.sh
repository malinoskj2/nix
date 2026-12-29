# shellcheck shell=bash
no_tools() {
  exec "$MCP_LAZY" --manifest "$MANIFESTS/no-tools.json" -- "$FALSE"
}

trusted_project() {
  local project
  cd -P . || return 1
  for project in "${TRUSTED_PROJECTS[@]}"; do
    [[ $PWD == "$project" ]] && return 0
  done
  return 1
}

[[ -e $CONTAINER_MARKER ]] || no_tools
trusted_project || no_tools
[[ -f artisan && -f vendor/autoload.php && -f vendor/laravel/boost/composer.json ]] || no_tools

# A dev shell's PHP is the one the project chose.
php=$(type -P php) || php=$FALLBACK_PHP
exec "$MCP_LAZY" --manifest "$MANIFESTS/laravel-boost.json" -- "$php" artisan boost:mcp
